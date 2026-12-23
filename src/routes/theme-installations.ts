import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore, type Tenant } from '../tenant.js';
import { ThemeConfigurationSchema } from '@snapshop/theme-contract';

const slug = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const installationDefaults = z.object({
  settings: z.record(z.string(), z.unknown()),
  pages: z.record(z.string(), z.unknown()),
}).strict();

export async function installTheme(db: Db, tenant: Tenant, themeSlug: string) {
  const complimentary = false;
  const result = await sql<{
    id: string; version: string | null; price_cents: number; installation_defaults: unknown;
  }>`select id, version, price_cents, installation_defaults from themes
    where slug = ${themeSlug} and (status = 'published' or (status = 'preview' and ${complimentary})) for share`.execute(db);
  const theme = result.rows[0];
  if (!theme) return 'unavailable' as const;
  const existingInstallation = await db.selectFrom('store_theme_installations').select('theme_id')
    .where('store_id', '=', tenant.storeId).where('theme_id', '=', theme.id).executeTakeFirst();
  if (existingInstallation) return 'already_installed' as const;
  if (theme.price_cents > 0 && !complimentary) {
    const purchase = await db.selectFrom('store_theme_purchases').select('theme_id').where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).executeTakeFirst();
    if (!purchase) return 'purchase_unavailable' as const;
  }
  if (!theme.version || theme.installation_defaults === null) return 'unavailable' as const;
  const defaults = installationDefaults.safeParse(theme.installation_defaults);
  if (!defaults.success) throw new Error(`Invalid installation defaults for theme ${themeSlug}`);
  const inserted = await sql<{ theme_id: string }>`insert into store_theme_installations
    (store_id, theme_id, theme_version, draft_config)
    values (${tenant.storeId}::uuid, ${theme.id}::uuid, ${theme.version}, ${JSON.stringify(defaults.data)}::jsonb)
    on conflict (store_id, theme_id) do nothing returning theme_id`.execute(db);
  if (inserted.rows.length === 0) return 'already_installed' as const;
  await audit(db, tenant, 'theme.installed', 'theme', theme.id, { slug: themeSlug, version: theme.version });
  return 'installed' as const;
}

export const themeInstallationRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/theme-installations', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const result = await sql<{ slug: string; name: string; theme_version: string; available_version:string|null; update_available:boolean; draft_config: unknown; installed_at: Date }>`
      select t.slug, t.name, i.theme_version, t.version as available_version,
        (t.version is not null and t.version <> i.theme_version) as update_available, i.draft_config, i.installed_at
      from store_theme_installations i join themes t on t.id = i.theme_id
      where i.store_id = ${req.tenant!.storeId}::uuid order by i.installed_at, t.slug`.execute(db);
    return { items: result.rows };
  });

  app.post('/stores/:storeId/theme-installations/:slug/update', { preHandler: requireStore(db, 'themes:manage') }, async (req,reply)=>{
    const tenant=req.tenant!;const {slug:themeSlug}=z.object({slug}).parse(req.params);
    const theme=await db.selectFrom('themes').select(['id','version','status']).where('slug','=',themeSlug).where('status','=','published').executeTakeFirst();
    if(!theme||!theme.version)return reply.code(404).send({error:'theme_update_unavailable'});
    const targetVersion=theme.version;
    const result=await db.transaction().execute(async(trx)=>{
      const installed=await trx.selectFrom('store_theme_installations').select(['theme_version']).where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).forUpdate().executeTakeFirst();
      if(!installed)return {error:'theme_not_installed' as const};
      if(installed.theme_version===targetVersion)return {updated:false,previousVersion:installed.theme_version,version:targetVersion};
      const editor=await trx.selectFrom('store_theme_editor_configs').select(['draft_config','published_config','version']).where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).forUpdate().executeTakeFirst();
      if(editor){
        const draft=ThemeConfigurationSchema.safeParse(editor.draft_config);
        const published=editor.published_config===null?null:ThemeConfigurationSchema.safeParse(editor.published_config);
        if(!draft.success||draft.data.themeId!==themeSlug||(published&&(!published.success||published.data.themeId!==themeSlug)))return {error:'theme_update_needs_migration' as const};
        await trx.updateTable('store_theme_editor_configs').set({draft_config:{...draft.data,themeVersion:targetVersion},published_config:published?{...published.data,themeVersion:targetVersion}:null,version:sql`${Number(editor.version)+1}`,updated_by:tenant.userId,updated_at:new Date()}).where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).execute();
      }
      await trx.updateTable('store_theme_installations').set({theme_version:targetVersion}).where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).execute();
      return {updated:true,previousVersion:installed.theme_version,version:targetVersion};
    });
    if('error'in result)return reply.code(result.error==='theme_not_installed'?404:409).send({error:result.error});
    if(result.updated)await audit(db,tenant,'theme.updated','theme',theme.id,{from:result.previousVersion,to:result.version});
    return result;
  });

  app.post('/stores/:storeId/themes/:slug/review', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant=req.tenant!;
    const {slug:themeSlug}=z.object({slug}).parse(req.params);
    const body=z.object({rating:z.number().int().min(1).max(5),title:z.string().trim().min(3).max(100),body:z.string().trim().min(20).max(3000)}).parse(req.body);
    const theme=await db.selectFrom('themes').select(['id','status']).where('slug','=',themeSlug).where('status','=','published').executeTakeFirst();
    if(!theme)return reply.code(404).send({error:'theme_not_available'});
    const [installed,purchased]=await Promise.all([
      db.selectFrom('store_theme_installations').select('theme_id').where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).executeTakeFirst(),
      db.selectFrom('store_theme_purchases').select('theme_id').where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).executeTakeFirst(),
    ]);
    if(!installed&&!purchased)return reply.code(403).send({error:'theme_experience_required'});
    const review=await db.insertInto('theme_reviews').values({theme_id:theme.id,store_id:tenant.storeId,author_user_id:tenant.userId,rating:body.rating,title:body.title,body:body.body,status:'published'})
      .onConflict((oc)=>oc.columns(['theme_id','store_id']).doUpdateSet({author_user_id:tenant.userId,rating:body.rating,title:body.title,body:body.body,status:'published',updated_at:new Date()}))
      .returning(['id','rating','title','body','updated_at']).executeTakeFirstOrThrow();
    await audit(db,tenant,'theme.review_submitted','theme',theme.id,{rating:body.rating});
    return reply.code(200).send({review});
  });

  app.post('/stores/:storeId/theme-installations/:slug', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const params = z.object({ slug }).parse(req.params);
    const outcome = await db.transaction().execute((trx) => installTheme(trx, tenant, params.slug));
    if (outcome === 'unavailable') return reply.code(404).send({ error: 'theme_installation_unavailable' });
    if (outcome === 'purchase_unavailable') return reply.code(409).send({ error: 'theme_purchase_unavailable' });
    return reply.code(outcome === 'installed' ? 201 : 200).send({ status: outcome });
  });
};
