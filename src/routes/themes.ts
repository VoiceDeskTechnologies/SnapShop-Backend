import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Db } from '../db/index.js';

const slug = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const usd = z.string().regex(/^\d{1,5}(?:\.\d{1,2})?$/).transform((value) => {
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
});
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  category: slug.optional(),
  feature: slug.optional(),
  style: z.string().trim().min(1).max(100).optional(),
  tier: z.enum(['free', 'premium']).optional(),
  minPrice: usd.optional(),
  maxPrice: usd.optional(),
  sort: z.enum(['newest', 'name', 'price_asc', 'price_desc']).default('newest'),
  limit: z.coerce.number().int().min(1).max(48).default(12),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
}).refine((value) => value.minPrice === undefined || value.maxPrice === undefined || value.minPrice <= value.maxPrice,
  { message: 'Minimum price must not exceed maximum price', path: ['minPrice'] });

export const themeCatalogueRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/themes/:slug/reviews', async (req,reply) => {
    const {slug:themeSlug}=z.object({slug}).parse(req.params);
    const theme=await db.selectFrom('themes').select('id').where('slug','=',themeSlug).where('status','in',['preview','published']).executeTakeFirst();
    if(!theme)return reply.code(404).send({error:'theme_not_found'});
    const [summary,reviews]=await Promise.all([
      db.selectFrom('theme_reviews').select([sql<number>`coalesce(avg(rating),0)::numeric(4,2)`.as('average'),sql<number>`count(*)`.as('count')]).where('theme_id','=',theme.id).where('status','=','published').executeTakeFirstOrThrow(),
      db.selectFrom('theme_reviews as r').innerJoin('stores as s','s.id','r.store_id').select(['r.id','r.rating','r.title','r.body','r.updated_at','s.name as store_name']).where('r.theme_id','=',theme.id).where('r.status','=','published').orderBy('r.updated_at','desc').limit(50).execute(),
    ]);
    return {average:Number(summary.average),count:Number(summary.count),reviews};
  });

  app.get('/public/themes/filters', async () => {
    const [categories, features, styles] = await Promise.all([
      db.selectFrom('theme_categories as c').innerJoin('theme_category_assignments as a', 'a.category_slug', 'c.slug')
        .innerJoin('themes as t', 't.id', 'a.theme_id').select(['c.slug', 'c.name'])
        .where('t.slug','=','fashion-snapshop').where('t.status', 'in', ['preview', 'published']).distinct().orderBy('c.name').execute(),
      db.selectFrom('theme_features as f').innerJoin('theme_feature_assignments as a', 'a.feature_slug', 'f.slug')
        .innerJoin('themes as t', 't.id', 'a.theme_id').select(['f.slug', 'f.name'])
        .where('t.status', 'in', ['preview', 'published']).where('t.slug','=','fashion-snapshop').distinct().orderBy('f.name').execute(),
      db.selectFrom('themes').select('design_style').where('slug','=','fashion-snapshop').where('status', 'in', ['preview', 'published'])
        .where('design_style', 'is not', null).distinct().orderBy('design_style').execute(),
    ]);
    return { categories, features, styles: styles.flatMap((row) => row.design_style === null ? [] : [row.design_style]) };
  });

  app.get('/public/themes', async (req) => {
    const filters = listQuery.parse(req.query);
    let query = db.selectFrom('themes as t')
      .select(['t.id', 't.slug', 't.name', 't.description', 't.price_cents', 't.currency', 't.design_style', 't.published_at', 't.status', 't.preview_image', 't.demo_path'])
      .where('t.status', 'in', ['preview', 'published']).where('t.slug','=','fashion-snapshop');
    if (filters.q) {
      const search = `%${filters.q.replace(/[%_\\]/g, '\\$&')}%`;
      query = query.where((eb) => eb.or([eb('t.name', 'ilike', search), eb('t.description', 'ilike', search)]));
    }
    if (filters.tier === 'free') query = query.where('t.price_cents', '=', 0);
    if (filters.tier === 'premium') query = query.where('t.price_cents', '>', 0);
    if (filters.minPrice !== undefined) query = query.where('t.price_cents', '>=', filters.minPrice);
    if (filters.maxPrice !== undefined) query = query.where('t.price_cents', '<=', filters.maxPrice);
    if (filters.style) query = query.where('t.design_style', '=', filters.style);
    const { category, feature } = filters;
    if (category) query = query.where((eb) => eb.exists(
      eb.selectFrom('theme_category_assignments as a').select('a.theme_id')
        .whereRef('a.theme_id', '=', 't.id').where('a.category_slug', '=', category),
    ));
    if (feature) query = query.where((eb) => eb.exists(
      eb.selectFrom('theme_feature_assignments as a').select('a.theme_id')
        .whereRef('a.theme_id', '=', 't.id').where('a.feature_slug', '=', feature),
    ));
    const count = await query.clearSelect().select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    if (filters.sort === 'price_asc') query = query.orderBy('t.price_cents', 'asc');
    else if (filters.sort === 'price_desc') query = query.orderBy('t.price_cents', 'desc');
    else if (filters.sort === 'name') query = query.orderBy('t.name', 'asc');
    else query = query.orderBy('t.published_at', 'desc');
    const rows = await query.orderBy('t.id').limit(filters.limit + 1).offset(filters.offset).execute();
    const items = rows.slice(0, filters.limit);
    const categories = items.length === 0 ? [] : await db.selectFrom('theme_category_assignments as a')
      .innerJoin('theme_categories as c', 'c.slug', 'a.category_slug')
      .select(['a.theme_id', 'c.name']).where('a.theme_id', 'in', items.map((item) => item.id))
      .orderBy('c.name').execute();
    return {
      items: items.map((item) => ({ ...item, categories: categories.filter((category) => category.theme_id === item.id).map((category) => category.name) })),
      limit: filters.limit,
      offset: filters.offset,
      total: Number(count.total),
      hasMore: rows.length > filters.limit,
    };

  });

  app.get('/public/themes/:slug', async (req, reply) => {
    const params = z.object({ slug }).parse(req.params);
    const theme = await db.selectFrom('themes').select([
      'id', 'slug', 'name', 'description', 'price_cents', 'currency', 'design_style', 'developer', 'version', 'published_at', 'updated_at', 'status', 'preview_image', 'demo_path',
    ]).where('slug', '=', params.slug).where('slug','=','fashion-snapshop').where('status', 'in', ['preview', 'published']).executeTakeFirst();
    if (!theme) return reply.code(404).send({ error: 'not_found' });
    const [categories, features] = await Promise.all([
      db.selectFrom('theme_category_assignments as a').innerJoin('theme_categories as c', 'c.slug', 'a.category_slug')
        .select(['c.slug', 'c.name']).where('a.theme_id', '=', theme.id).orderBy('c.name').execute(),
      db.selectFrom('theme_feature_assignments as a').innerJoin('theme_features as f', 'f.slug', 'a.feature_slug')
        .select(['f.slug', 'f.name']).where('a.theme_id', '=', theme.id).orderBy('f.name').execute(),
    ]);
    return { theme, categories, features };
  });

  app.get('/public/themes/by-id/:themeId', async (req, reply) => {
    const { themeId } = z.object({ themeId: z.string().uuid() }).parse(req.params);
    const theme = await db.selectFrom('themes').select(['id','slug','name','description','price_cents','currency','status','version','preview_image'])
      .where('id','=',themeId).where('slug','=','fashion-snapshop').where('status','in',['preview','published']).executeTakeFirst();
    if (!theme) return reply.code(404).send({ error: 'not_found' });
    return { theme };
  });
};
