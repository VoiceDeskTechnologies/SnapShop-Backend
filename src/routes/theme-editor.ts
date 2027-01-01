import type { FastifyPluginAsync } from 'fastify';
import { commerceSlots, resolveCommerceSlot, ThemeStudioSchema, migrateLegacyStorefrontSnapshot, ThemeConfigurationSchema } from '#theme-contract';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { editorStorefrontSettings } from './storefront.js';
import { audit, requireStore } from '../tenant.js';

const pageBodySection = (section: z.infer<typeof ThemeConfigurationSchema>['templates'][string]['sections'][number]) =>
  section.type !== 'header' && section.type !== 'footer' && (section.type !== 'announcement' || section.settings.sectionZone === 'template');

const pageLayoutKey = /^layout:(products|collections|search|policy(?::[a-z0-9-]{1,80})?|about|faq|shipping|checkout|missing):(before|after)$/;
const presentationKey = /^(layout:(products|collections|search|policy(?::[a-z0-9-]{1,80})?|about|faq|shipping|checkout|missing)|cart|password|(blog|article):[a-z0-9-]+|(product|collection)(:custom:[a-zA-Z0-9_-]+)?)$/;
const productBlockIds = ['browse', 'vendor', 'title', 'rating', 'price', 'options', 'sku', 'inventory', 'quantity', 'purchase', 'description', 'tags', 'delivery', 'accordion', 'badges', 'embed', 'reviews', 'recommendations', 'recent', 'usp'] as const;
const productColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const nativeBlockSettings = z.object({
  color: productColor.optional(),
  background: productColor.optional(),
  fontSize: z.number().int().min(12).max(72).optional(),
  padding: z.number().int().min(0).max(40).optional(),
  width: z.number().int().min(25).max(100).optional(),
  alignment: z.enum(['start', 'center', 'end']).optional(),
  imageFit: z.enum(['contain', 'cover']).optional(),
  imageRatio: z.enum(['square', 'portrait', 'landscape']).optional(),
  mode: z.string().max(30).optional(),
  label: z.string().max(120).optional(),
  body: z.string().max(8000).optional(),
  source: z.string().max(120).optional(),
  icon: z.enum(['truck', 'ruler', 'leaf', 'heart']).optional(),
  accent: productColor.optional(),
  secondary: z.boolean().optional(),
  compact: z.boolean().optional(),
  enabled: z.boolean().optional(),
  count: z.number().int().min(0).max(99).optional(),
  columns: z.number().int().min(2).max(5).optional(),
  lineHeight: z.number().int().min(90).max(180).optional(),
  swatches: z.enum(['text', 'color', 'image']).optional(),
  unavailable: z.enum(['cross', 'hide']).optional(),
  giftProduct: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
}).strict();
const nodeId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const layoutSettings = z.object({
  scheme: z.string().max(80).optional(), width: z.enum(['narrow', 'wide', 'full']).optional(),
  spacing: z.enum(['compact', 'roomy']).optional(), alignment: z.literal('center').optional(),
  intro: z.string().max(500).optional(), gallery: z.enum(['right', 'stacked']).optional(),
  mediaWidth: z.enum(['45', '55', '65']).optional(), mediaPosition: z.enum(['left', 'right']).optional(),
  mediaGallery: z.enum(['stacked', 'grid', 'bottom', 'left']).optional(), mobile: z.enum(['thumbnails', 'hidden', 'dots']).optional(),
  zoom: z.enum(['lightbox', 'hover', 'none']).optional(), sticky: z.boolean().optional(),
  paddingTop: z.number().int().min(0).max(100).optional(), paddingBottom: z.number().int().min(0).max(100).optional(),
}).strict();
const blockType = z.enum(['gallery', ...productBlockIds]);
const nativeNode = z.object({ type: blockType, settings: nativeBlockSettings, disabled: z.boolean().optional() }).strict();
const emptyBlocks = z.object({}).strict();
const exactOrder = (order: string[], nodes: Record<string, unknown>) =>
  order.length === Object.keys(nodes).length && new Set(order).size === order.length && order.every(id => Object.hasOwn(nodes, id));
const mainProduct = z.object({
  type: z.literal('product-information'), settings: layoutSettings,
  blocks: z.record(nodeId, nativeNode), block_order: z.array(nodeId).max(productBlockIds.length),
}).strict().refine(section => exactOrder(section.block_order, section.blocks)
  && Object.values(section.blocks).some(block => block.type === 'gallery' && !block.disabled)
  && new Set(Object.values(section.blocks).map(block => block.type)).size === section.block_order.length
  && Object.values(section.blocks).every(block => !['reviews', 'recommendations', 'recent', 'usp'].includes(block.type)));
const extraProduct = z.object({
  type: z.enum(['reviews', 'recommendations', 'recent', 'usp']), settings: nativeBlockSettings,
  disabled: z.boolean().optional(), blocks: emptyBlocks, block_order: z.array(nodeId).length(0),
}).strict();
const nativeProductTemplate = z.object({
  order: z.array(nodeId).min(1).max(5), sections: z.record(nodeId, z.union([mainProduct, extraProduct])),
}).strict().refine(tree => exactOrder(tree.order, tree.sections)
  && tree.sections[tree.order[0]!]?.type === 'product-information'
  && new Set(Object.values(tree.sections).map(section => section.type)).size === tree.order.length);

const pagePresentation = z.record(z.string().regex(presentationKey), z.object({
  scheme: z.string().max(80).optional(),
  width: z.enum(['narrow', 'wide', 'full']).optional(),
  spacing: z.enum(['compact', 'roomy']).optional(),
  alignment: z.literal('center').optional(),
  intro: z.string().max(500).optional(),
  gallery: z.enum(['right', 'stacked']).optional(),
  cards: z.enum(['standard', 'editorial', 'compact', '3d']).optional(),
  productBlocks: z.array(z.object({
    id: z.enum(productBlockIds),
    enabled: z.boolean(),
    removed: z.boolean().optional(),
  }).strict()).max(productBlockIds.length).refine(blocks => new Set(blocks.map(block => block.id)).size === blocks.length).optional(),
  productStyles: z.partialRecord(z.enum(['gallery', ...productBlockIds]), nativeBlockSettings).optional(),
  productTemplate: nativeProductTemplate.optional(),
  productMedia: z.object({
    width: z.enum(['45', '55', '65']).optional(),
    position: z.enum(['left', 'right']).optional(),
    gallery: z.enum(['stacked', 'grid', 'bottom', 'left']).optional(),
    mobile: z.enum(['thumbnails', 'hidden', 'dots']).optional(),
    zoom: z.enum(['lightbox', 'hover', 'none']).optional(),
    sticky: z.boolean().optional(),
    paddingTop: z.number().int().min(0).max(100).optional(),
    paddingBottom: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
}).strict());

function draftPatch(config: z.infer<typeof ThemeConfigurationSchema>) {
  // Older revisions only own section content. Do not reset unrelated settings on restore.
  const settings = config.settings.editorSettingsVersion === 1 ? editorStorefrontSettings.parse(config.settings) : null;
  if (settings && config.themeId !== settings.design.theme) return null;
  const layouts = Object.entries(config.templates).filter(([key]) => pageLayoutKey.test(key));
  z.array(z.object({
    key: z.string(),
    ids: z.array(z.string()).max(30).refine(ids => new Set(ids).size === ids.length, 'Section IDs must be unique'),
    valid: z.literal(true),
  })).parse(layouts.map(([key, template]) => ({
    key, ids: template.sections.map(section => section.id), valid: template.sections.every(pageBodySection),
  })));
  const studio = ThemeStudioSchema.parse(config.settings.themeStudio ?? {});
  const sharedHeader = config.sectionGroups.header?.sections;
  const sharedFooter = config.sectionGroups.footer?.sections;
  function withGroups(sections: NonNullable<typeof sharedHeader>) {
    return [
      ...(sharedHeader ?? []),
      ...sections.filter(section => !(sharedHeader && (section.type === 'header' || (section.type === 'announcement' && section.settings.sectionZone !== 'template'))) && !(sharedFooter && section.type === 'footer')),
      ...(sharedFooter ?? []),
    ];
  }
  return {
    ...settings,
    themeStudio: studio,
    blogTemplates: Object.fromEntries(Object.entries(config.templates).filter(([key]) => /^(blog|article):/.test(key)).map(([key, value]) => [key, value.sections])),
    passwordSections: config.templates.password?.sections ?? [],
    themeAppEmbeds: config.appEmbeds,
    sharedThemeGroups: Boolean(sharedHeader || sharedFooter),
    sections: withGroups(config.templates.home?.sections ?? []),
    pageSections: Object.fromEntries(Object.entries(config.templates)
      .filter(([key]) => key.startsWith('page:')).map(([key, value]) => [key.slice(5), withGroups(value.sections)])),
    pagePresentation: pagePresentation.parse(config.settings.pagePresentation ?? {}),
    pageLayouts: Object.fromEntries(layouts.map(([key, value]) => [key, value.sections])),
    commerceSections: {
      ...Object.fromEntries(commerceSlots.map(slot => [slot.key, []])),
      ...Object.fromEntries(Object.entries(config.templates).filter(([key]) => resolveCommerceSlot(key)).map(([key, value]) => [key, value.sections])),
    },
  };
}

const uuid = z.string().uuid();
const slug = z.string().trim().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

async function loadEditorConfig(db: Db, storeId: string) {
  const active = await sql<{ theme_id: string; theme_slug: string; theme_version: string; draft_config: unknown; version: string; published_config: unknown | null; published_version: string | null; published_at: Date | null; draft: Record<string, unknown> | null }>`
    select t.id::text as theme_id, t.slug as theme_slug, coalesce(i.theme_version,t.version,'1.0.0') as theme_version,
      c.draft_config, coalesce(c.version,0)::text as version, c.published_config, c.published_version::text, c.published_at,
      f.draft
    from storefronts f join stores s on s.id=f.store_id
    left join lateral (select case coalesce(f.draft #>> '{design,theme}', f.published #>> '{design,theme}', 'origin') when 'default' then 'origin' else coalesce(f.draft #>> '{design,theme}', f.published #>> '{design,theme}', 'origin') end as active_slug) a on true
    join lateral (select candidate.id, candidate.slug, candidate.version from themes candidate
      where candidate.slug = a.active_slug or (candidate.slug = 'origin' and not exists (select 1 from themes active where active.slug = a.active_slug))
      order by (candidate.slug = a.active_slug) desc, (candidate.slug = 'origin') desc limit 1) t on true
    left join store_theme_installations i on i.store_id=s.id and i.theme_id=t.id
      left join store_theme_editor_configs c on c.store_id=s.id and c.theme_id=t.id
    where s.id=${storeId}::uuid`.execute(db);
  const row = active.rows[0];
  if (!row) return null;
  let configuration = row.draft_config;
  let warnings: string[] = [];
  if (!configuration) {
    const migrated = migrateLegacyStorefrontSnapshot(row.draft ?? {}, row.theme_slug, row.theme_version);
    if (!migrated.success) return { row, configuration: null, warnings: ['Existing theme data needs review before editor migration.'], migrationIssues: migrated.issues };
    configuration = migrated.data;
    warnings = migrated.warnings;
  }
  return { row, configuration, warnings, migrationIssues: [] };
}

export const themeEditorRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/theme-editor/config', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { storeId } = req.tenant!;
    const loaded = await loadEditorConfig(db, storeId);
    if (!loaded) return reply.code(404).send({ error: 'theme_not_installed' });
    const installedApps = await db.selectFrom('store_app_installations as installation')
      .innerJoin('platform_apps as app', 'app.id', 'installation.app_id')
      .select(['app.slug', 'app.name', 'app.short_description', 'app.icon_key', 'installation.status'])
      .where('installation.store_id', '=', storeId).where('installation.uninstalled_at', 'is', null)
      .orderBy('app.name').execute();
    return {
      theme: { id: loaded.row.theme_id, slug: loaded.row.theme_slug, version: loaded.row.theme_version },
      config: loaded.configuration,
      installedApps,
      storefrontApps: installedApps.filter(item => item.status === 'installed' && ['wishlist', 'snap-reviews'].includes(item.slug)).map(item => item.slug),
      version: Number(loaded.row.version),
      publishedVersion: loaded.row.published_version === null ? null : Number(loaded.row.published_version),
      publishedAt: loaded.row.published_at,
      migrationWarnings: loaded.warnings,
      migrationIssues: loaded.migrationIssues,
    };
  });

  app.put('/stores/:storeId/theme-editor/config', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ expectedVersion: z.number().int().min(0), config: z.unknown(), description: z.string().trim().max(240).default('Draft saved') }).strict().parse(req.body);
    const configuration = ThemeConfigurationSchema.safeParse(body.config);
    if (!configuration.success) return reply.code(400).send({ error: 'invalid_theme_configuration', issues: configuration.error.issues.map(({ path, message }) => ({ path, message })) });
    const current = await loadEditorConfig(db, tenant.storeId);
    if (!current) return reply.code(404).send({ error: 'theme_not_installed' });
    if (configuration.data.themeId !== current.row.theme_slug || configuration.data.themeVersion !== current.row.theme_version) return reply.code(409).send({ error: 'theme_configuration_mismatch' });

    const patch = draftPatch(configuration.data);
    if (!patch) return reply.code(409).send({ error: 'theme_configuration_mismatch' });
    const saved = await db.transaction().execute(async (trx) => {
      // Lock the parent even for the first revision, when no config row exists yet.
      await trx.selectFrom('storefronts').select('store_id').where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirstOrThrow();
      const active = await loadEditorConfig(trx, tenant.storeId);
      if (active?.row.theme_id !== current.row.theme_id) return { conflict: true as const, version: Number(active?.row.version ?? 0) };
      const locked = await trx.selectFrom('store_theme_editor_configs').select(['version']).where('store_id','=',tenant.storeId).where('theme_id','=',current.row.theme_id).forUpdate().executeTakeFirst();
      const version = Number(locked?.version ?? 0);
      if (version !== body.expectedVersion) return { conflict: true as const, version };
      const nextVersion = version + 1;
      await trx.insertInto('store_theme_editor_configs').values({ store_id: tenant.storeId, theme_id: current.row.theme_id, contract_version: configuration.data.contractVersion, draft_config: configuration.data, published_config: null, version: nextVersion, published_version: null, updated_by: tenant.userId, published_at: null })
        .onConflict((conflict) => conflict.columns(['store_id','theme_id']).doUpdateSet({ contract_version: configuration.data.contractVersion, draft_config: configuration.data, version: nextVersion, updated_by: tenant.userId, updated_at: new Date() })).execute();
      await sql`update storefronts set draft = draft || ${JSON.stringify(patch)}::jsonb
        where store_id=${tenant.storeId}::uuid`.execute(trx);
      await trx.insertInto('store_theme_editor_revisions').values({ store_id: tenant.storeId, theme_id: current.row.theme_id, revision_number: nextVersion, config: configuration.data, revision_type: 'draft', description: body.description, created_by: tenant.userId }).execute();
      await audit(trx, tenant, 'theme_editor.draft_saved', 'theme', current.row.theme_id, { version: nextVersion });
      return { conflict: false as const, version: nextVersion };
    });
    if (saved.conflict) return reply.code(409).send({ error: 'theme_revision_conflict', currentVersion: saved.version });
    return { ok: true, version: saved.version };
  });

  app.get('/stores/:storeId/theme-editor/revisions', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!; const loaded = await loadEditorConfig(db, tenant.storeId);
    if (!loaded) return { items: [] };
    const items = await db.selectFrom('store_theme_editor_revisions').select(['id','revision_number','revision_type','description','created_by','created_at'])
      .where('store_id','=',tenant.storeId).where('theme_id','=',loaded.row.theme_id).orderBy('revision_number','desc').limit(100).execute();
    return { items: items.map((item) => ({ ...item, revision_number: Number(item.revision_number) })) };
  });

  app.post('/stores/:storeId/theme-editor/revisions/:revisionId/restore', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const { revisionId } = z.object({ revisionId: uuid }).parse(req.params);
    const loaded = await loadEditorConfig(db, tenant.storeId); if (!loaded) return reply.code(404).send({ error: 'theme_not_installed' });
    const restored = await db.transaction().execute(async (trx) => {
      const revision = await trx.selectFrom('store_theme_editor_revisions').select(['config','revision_number']).where('id','=',revisionId).where('store_id','=',tenant.storeId).where('theme_id','=',loaded.row.theme_id).executeTakeFirst();
      if (!revision) return null;
      const config = ThemeConfigurationSchema.safeParse(revision.config); if (!config.success) return false;
      await trx.selectFrom('storefronts').select('store_id').where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirstOrThrow();
      const active = await loadEditorConfig(trx, tenant.storeId);
      if (active?.row.theme_id !== loaded.row.theme_id) return false;
      const patch = draftPatch(config.data);
      if (!patch) return false;
      const current = await trx.selectFrom('store_theme_editor_configs').select('version').where('store_id','=',tenant.storeId).where('theme_id','=',loaded.row.theme_id).forUpdate().executeTakeFirst();
      const nextVersion = Number(current?.version ?? 0) + 1;
      await trx.updateTable('store_theme_editor_configs').set({ draft_config: config.data, version: nextVersion, updated_by: tenant.userId, updated_at: new Date() }).where('store_id','=',tenant.storeId).where('theme_id','=',loaded.row.theme_id).execute();
      await sql`update storefronts set draft = draft || ${JSON.stringify(patch)}::jsonb
        where store_id=${tenant.storeId}::uuid`.execute(trx);
      await trx.insertInto('store_theme_editor_revisions').values({ store_id: tenant.storeId, theme_id: loaded.row.theme_id, revision_number: nextVersion, config: config.data, revision_type: 'restored', description: `Restored revision ${revision.revision_number}`, created_by: tenant.userId }).execute();
      await audit(trx, tenant, 'theme_editor.revision_restored', 'theme', loaded.row.theme_id, { revisionId, restoredFrom: Number(revision.revision_number), version: nextVersion });
      return nextVersion;
    });
    if (restored === null) return reply.code(404).send({ error: 'revision_not_found' });
    if (restored === false) return reply.code(409).send({ error: 'revision_configuration_invalid' });
    return { ok: true, version: restored };
  });
};
