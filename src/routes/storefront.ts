<<<<<<< HEAD
import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { renderLiquidStorefront, THEME_CODE_STARTER, validateThemeTemplate } from '../storefront-liquid.js';
import { canStoreOperate } from '../subscriptions/access.js';
import { imageUploadSchema, InvalidImageError, MAX_IMAGE_BASE64, processImage } from '../image-upload.js';
import { audit, requireStore } from '../tenant.js';
import { installTheme } from './theme-installations.js';
import { getGoogleStorage } from '../google-storage.js';
import { mediaRange } from '../media-range.js';

const config = z.object({ headline: z.string().trim().min(1).max(120), description: z.string().max(1000) });
const announcement = z.object({ text: z.string().trim().max(180), motion: z.enum(['still', 'scroll']) });
const storefrontAppearance = z.object({
  headingFont: z.enum(['serif','sans','display','grotesk','rounded','mono']), bodyFont: z.enum(['sans','serif','rounded','mono']),
  bodySize: z.number().int().min(12).max(20), headingScale: z.number().int().min(80).max(150),
  textColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), buttonTextColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  buttonStyle: z.enum(['solid','outline','pill']), buttonRadius: z.number().int().min(0).max(40),
  headerLayout: z.enum(['logo-left','logo-center','stacked']), headerHeight: z.number().int().min(56).max(104), headerBorder: z.boolean(), showSearch: z.boolean(), showBag: z.boolean(), showAccount: z.boolean(),
  letterSpacing: z.number().min(-1).max(4).optional(), lineHeight: z.number().min(100).max(200).optional(),
  logoWidth: z.number().min(40).max(300).optional(), mobileLogoUrl: z.string().max(2048).optional(), faviconUrl: z.string().max(2048).optional(),
  pageWidth: z.number().min(1000).max(1600).optional(), gridGap: z.number().min(0).max(64).optional(), sectionSpacing: z.number().min(0).max(100).optional(),
  buttonBorder: z.number().min(0).max(5).optional(), cardRadius: z.number().min(0).max(40).optional(), cardShadow: z.number().min(0).max(100).optional(),
  cardAspectRatio: z.enum(['adapt', 'portrait', 'square']).optional(), quickAdd: z.boolean().optional(), hoverZoom: z.boolean().optional(),
  showCurrencyCode: z.boolean().optional(), customCss: z.string().max(10000).optional(),
  predictiveSearch: z.boolean().optional(), searchShowVendor: z.boolean().optional(), searchShowPrice: z.boolean().optional(),
  colorSchemes: z.array(z.object({
    id: z.string().uuid(), name: z.string().trim().max(60), background: z.string().regex(/^#[0-9a-f]{6}$/i),
    text: z.string().regex(/^#[0-9a-f]{6}$/i), accent: z.string().regex(/^#[0-9a-f]{6}$/i), buttonText: z.string().regex(/^#[0-9a-f]{6}$/i),
  }).strict()).max(8).optional(),
}).strict();
const cartSettings = z.object({
  mode: z.enum(['page', 'drawer', 'popout']),
  drawerPosition: z.enum(['left', 'right']),
  openAnimation: z.enum(['slide', 'fade', 'none']),
  overlay: z.boolean(), autoOpenAfterAdd: z.boolean(), continueShopping: z.boolean(),
  showDiscountField: z.boolean(), showPayPalCheckout: z.boolean().default(false), showShippingEstimate: z.boolean(), showFreeShippingProgress: z.boolean(),
  showRecommendations: z.boolean(), showQuantityControls: z.boolean(),
  checkoutButtonStyle: z.enum(['primary', 'outline']),
  showCartNote: z.boolean().optional(), showVendor: z.boolean().optional(), freeShippingThresholdCents: z.number().int().min(0).max(100000000).optional(),
}).strict();
const catalogFilters = z.object({ layout: z.enum(['collapsible','inline','sidebar']), filters: z.array(z.enum(['vendor','type','category','availability','size','color','price'])).max(7), showSort: z.boolean() }).strict();
// Use the same field validation for standalone settings routes and versioned saves.
export const editorStorefrontSettings = z.object({
  design: z.object({
    theme: z.literal('fashion-snapshop'),
    layout: z.enum(['editorial-luxe', 'bold-streetwear', 'modern-boutique']),
  }).strict(),
  appearance: storefrontAppearance,
  cartSettings,
  catalogFilters,
});

const storefrontSection = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  type: z.enum(['announcement', 'header', 'menu', 'hero', 'slideshow', 'featured-products', 'collection-grid', 'collection-list', 'fashion-categories', 'rich-text', 'image-text', 'video', 'image-gallery', 'benefits', 'faq', 'testimonials', 'promotional-banner', 'logo-showcase', 'socials', 'footer']),
  enabled: z.boolean(),
  blocks: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    type: z.literal('link'),
    enabled: z.boolean(),
    settings: z.object({ label: z.string().max(100), href: z.string().max(2000) }).strict(),
  }).strict()).max(20).optional(),
  // Section settings include pixel dimensions such as hero height (620px),
  // alongside small counts and speeds. A 0–100 ceiling rejects valid theme presets.
  settings: z.record(z.string(), z.union([z.string().max(2000), z.number().finite().min(0).max(2000), z.boolean()])).default({}),
}).strict();
const storefrontSections = z.object({ sections: z.array(storefrontSection).max(30), pageHandle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120).nullable().optional() }).refine(
  ({ sections }) => new Set(sections.map(({ id }) => id)).size === sections.length,
  { message: 'section_ids_must_be_unique' },
);
function publicMediaPaths(value: unknown, slug: string): unknown {
  if (typeof value === 'string') return value.replace(/\/online-store\/editor\/media\/([0-9a-f-]{36})/gi, `/shop/${encodeURIComponent(slug)}/media/$1`);
  if (Array.isArray(value)) return value.map((item) => publicMediaPaths(item, slug));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, publicMediaPaths(item, slug)]));
  return value;
}
function enforceSnapShopBranding(value: unknown, canRemoveBranding: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => enforceSnapShopBranding(item, canRemoveBranding));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const result = Object.fromEntries(Object.entries(record).map(([key, item]) => [key, enforceSnapShopBranding(item, canRemoveBranding)]));
  if (!canRemoveBranding && record.type === 'footer' && record.settings && typeof record.settings === 'object' && !Array.isArray(record.settings)) {
    result.settings = { ...(record.settings as Record<string, unknown>), showPoweredBy: true };
  }
  return result;
}
// Only known renderer types can be selected. installTheme also checks publication and purchase.
const design = z.union([
  z.object({
    theme: z.enum(['luxious', 'atelier-beauty', 'techline', 'paperform', 'haven', 'freshmarket']),
    initialSections: z.array(storefrontSection).max(30).optional(),
  }).strict(),
  z.object({
    theme: z.literal('hyperion'), layout: z.enum(['home-1', 'home-2', 'home-3']),
    initialSections: z.array(storefrontSection).max(30).optional(),
  }).strict(),
  z.object({ theme: z.literal('default'), initialSections: z.array(storefrontSection).max(30).optional() }).strict(),
  z.object({ theme: z.literal('fashion-snapshop'), layout: z.enum(['editorial-luxe','bold-streetwear','modern-boutique']), initialSections: z.array(storefrontSection).max(30).optional() }).strict(),
]);
const themeCodePath = z.enum(['layout/theme.liquid', 'templates/index.liquid', 'assets/theme.css']);
const mediaUploadInput = z.object({
  usage: z.enum(['hero','logo','section']), mediaType: z.enum(['image','video']),
  fileName: z.string().trim().min(1).max(180), contentType: z.string().trim().max(120),
  sizeBytes: z.number().int().positive(), alt: z.string().trim().max(160).default(''),
});

async function removeUnusedImages(db: Db, storeId: string) {
  await sql`delete from storefront_hero_images
    where store_id = ${storeId}::uuid
      and id::text is distinct from (select draft->>'heroImageId' from storefronts where store_id = ${storeId}::uuid)
      and id::text is distinct from (select published->>'heroImageId' from storefronts where store_id = ${storeId}::uuid)`.execute(db);
  await sql`delete from storefront_logo_images
    where store_id = ${storeId}::uuid
      and id::text is distinct from (select draft->>'logoImageId' from storefronts where store_id = ${storeId}::uuid)
      and id::text is distinct from (select published->>'logoImageId' from storefronts where store_id = ${storeId}::uuid)`.execute(db);
}

async function removeUnusedStorefrontMedia(db: Db, storeId: string) {
  const store = (await sql<{ draft: unknown; published: unknown }>`select draft, published from storefronts where store_id = ${storeId}::uuid`.execute(db)).rows[0];
  if (!store) return;
  const draft = JSON.stringify(store.draft ?? {}); const published = JSON.stringify(store.published ?? {});
  const collectionImages = new Set((await db.selectFrom('collections').select('image_asset_id').where('store_id','=',storeId).where('image_asset_id','is not',null).execute()).map((item) => item.image_asset_id));
  const media = await db.selectFrom('storefront_media_assets').select(['id','object_key','usage','collection_id']).where('store_id','=',storeId).execute();
  const unused = media.filter((item) => {
    if (item.usage === 'collection') return !collectionImages.has(item.id);
    if (item.usage === 'hero') return !draft.includes(`"heroImageId":"${item.id}"`) && !published.includes(`"heroImageId":"${item.id}"`);
    if (item.usage === 'logo') return !draft.includes(`"logoImageId":"${item.id}"`) && !published.includes(`"logoImageId":"${item.id}"`);
    return !draft.includes(item.id) && !published.includes(item.id);
  });
  if (!unused.length) return;
  // An asset absent from the active layout may still belong to a private
  // library, another installed design, or a revision the merchant can restore.
  const deleted = await sql<{ object_key: string }>`
    delete from storefront_media_assets a
    where a.store_id = ${storeId}::uuid and a.status = 'ready'
      and a.id in (${sql.join(unused.map(item => item.id))})
      and not exists (select 1 from storefronts s where s.store_id = a.store_id
        and (strpos(s.draft::text, a.id::text) > 0 or strpos(s.published::text, a.id::text) > 0))
      and not exists (select 1 from store_theme_editor_configs c where c.store_id = a.store_id
        and (strpos(c.draft_config::text, a.id::text) > 0 or strpos(c.published_config::text, a.id::text) > 0))
      and not exists (select 1 from store_theme_editor_revisions r where r.store_id = a.store_id
        and strpos(r.config::text, a.id::text) > 0)
    returning object_key`.execute(db);
  if (!deleted.rows.length) return;
  const google = getGoogleStorage();
  if (google) await Promise.all(deleted.rows.map((item) => google.bucket.file(item.object_key).delete({ ignoreNotFound:true }).catch(() => {})));
}

export const storefrontManagementRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/storefront', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const result = await sql<{ draft: unknown; published: unknown; published_at: Date | null }>`
      select draft, published, published_at from storefronts where store_id = ${req.tenant!.storeId}::uuid`.execute(db);
    return result.rows[0];
  });
  app.get('/stores/:storeId/theme-code', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const records = await db.selectFrom('store_theme_code').select(['path', 'draft_content', 'published_content'])
      .where('store_id', '=', req.tenant!.storeId).execute();
    return { items: Object.entries(THEME_CODE_STARTER).map(([path, starter]) => {
      const record = records.find((item) => item.path === path);
      return {
        path,
        draft: record?.draft_content ?? starter,
        published: record?.published_content ?? null,
        changed: Boolean(record && record.draft_content !== record.published_content),
      };
    }) };
  });
  app.post('/stores/:storeId/storefront/media/upload-url', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const body = mediaUploadInput.parse(req.body); const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const ext = body.fileName.split('.').pop()?.toLowerCase() ?? '';
    const imageTypes: Record<string,string> = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp' };
    const videoTypes: Record<string,string> = { mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime' };
    const validType = (body.mediaType === 'image' ? imageTypes : videoTypes)[ext];
    if (!validType || validType !== body.contentType || (body.mediaType === 'image' ? body.sizeBytes > 3 * 1024 * 1024 : body.sizeBytes > 500 * 1024 * 1024)) {
      return reply.code(400).send({ error: body.mediaType === 'image' ? 'unsupported_image_file' : 'unsupported_video_file' });
    }
    const id = crypto.randomUUID(); const safeName = body.fileName.replace(/[^a-zA-Z0-9._()-]+/g, '_').slice(0, 180);
    const objectKey = `stores/${tenant.storeId}/storefront/${body.usage}/${id}.${ext}`;
    await db.insertInto('storefront_media_assets').values({ id, store_id: tenant.storeId, collection_id: null, usage: body.usage, media_type: body.mediaType, object_key: objectKey, file_name: safeName, content_type: body.contentType, size_bytes: body.sizeBytes, alt: body.alt, status: 'uploading' }).execute();
    try {
      const [uploadUrl] = await google.bucket.file(objectKey).getSignedUrl({ action: 'write', contentType: body.contentType, expires: Date.now() + 15 * 60 * 1000, version: 'v4' });
      return reply.code(201).send({ assetId: id, uploadUrl, contentType: body.contentType });
    } catch (error) {
      await db.deleteFrom('storefront_media_assets').where('id', '=', id).where('store_id', '=', tenant.storeId).execute();
      req.log.error({ err: error, assetId: id }, 'Google Cloud Storage could not sign the storefront media upload');
      return reply.code(503).send({ error: 'google_storage_signing_failed' });
    }
  });
  app.post('/stores/:storeId/storefront/media/:assetId/complete', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const { assetId } = z.object({ assetId: z.string().uuid() }).parse(req.params); const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const asset = await db.selectFrom('storefront_media_assets').selectAll().where('id', '=', assetId).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!asset || asset.status !== 'uploading') return reply.code(404).send({ error: 'not_found' });
    const file = google.bucket.file(asset.object_key);
    try {
      const [metadata] = await file.getMetadata();
      if (Number(metadata.size) !== Number(asset.size_bytes) || metadata.contentType !== asset.content_type) return reply.code(400).send({ error: 'uploaded_asset_validation_failed' });
      if (asset.media_type === 'image') {
        const [raw] = await file.download();
        let optimized: Buffer;
        try { optimized = await processImage(raw.toString('base64')); }
        catch (error) { if (error instanceof InvalidImageError) return reply.code(400).send({ error: 'invalid_image' }); throw error; }
        await file.save(optimized, { resumable: false, metadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
        await db.updateTable('storefront_media_assets').set({ status: 'ready', content_type: 'image/webp', size_bytes: optimized.length }).where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
      } else await db.updateTable('storefront_media_assets').set({ status: 'ready' }).where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
      if (asset.usage === 'hero' || asset.usage === 'logo') {
        const key = asset.usage === 'hero' ? 'heroImageId' : 'logoImageId'; const altKey = asset.usage === 'hero' ? 'heroImageAlt' : 'logoImageAlt';
        await db.transaction().execute(async (trx) => {
          await sql`update storefronts set draft = jsonb_set(jsonb_set(draft, ${`{${key}}`}, ${JSON.stringify(assetId)}::jsonb, true), ${`{${altKey}}`}, ${JSON.stringify(asset.alt)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
          await audit(trx, tenant, `storefront.${asset.usage}_uploaded`, 'storefront', tenant.storeId, { assetId, fileName: asset.file_name, contentType: asset.media_type === 'image' ? 'image/webp' : asset.content_type });
        });
      } else await audit(db, tenant, 'storefront.media_uploaded', 'storefront', tenant.storeId, { assetId, fileName: asset.file_name, mediaType: asset.media_type });
      return reply.code(201).send({ ok: true, asset: { id: assetId, usage: asset.usage, mediaType: asset.media_type, fileName: asset.file_name, contentType: asset.media_type === 'image' ? 'image/webp' : asset.content_type, alt: asset.alt, url: `/online-store/editor/media/${assetId}` } });
    } catch (error) { req.log.error({ err: error, assetId }, 'Storefront media could not be verified in Google Cloud Storage'); return reply.code(502).send({ error: 'uploaded_asset_verification_failed' }); }
  });
  app.get('/stores/:storeId/storefront/media', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const { mediaType, query } = z.object({ mediaType: z.enum(['image', 'video']), query: z.string().trim().max(120).default('') }).parse(req.query);
    const items = await db.selectFrom('storefront_media_assets').select(['id','file_name','alt'])
      .where('store_id', '=', req.tenant!.storeId).where('status', '=', 'ready').where('media_type', '=', mediaType)
      .where('usage', 'in', ['hero', 'logo', 'section'])
      .$if(Boolean(query), builder => builder.where(sql<boolean>`strpos(lower(file_name), lower(${query})) > 0`))
      .orderBy('created_at', 'desc').limit(60).execute();
    return { items: items.map(item => ({ id: item.id, name: item.file_name, alt: item.alt, url: '/online-store/editor/media/' + item.id })) };
  });
  app.get('/stores/:storeId/storefront/media/:assetId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const { assetId } = z.object({ assetId: z.string().uuid() }).parse(req.params); const google = getGoogleStorage();
    const asset = await db.selectFrom('storefront_media_assets').select(['object_key','content_type']).where('id', '=', assetId).where('store_id', '=', tenant.storeId).where('status', '=', 'ready').executeTakeFirst();
    if (!asset || !google) return reply.code(asset ? 503 : 404).send({ error: asset ? 'google_storage_not_configured' : 'not_found' });
    const [url] = await google.bucket.file(asset.object_key).getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000, version: 'v4' });
    return { url, contentType: asset.content_type };
  });
  app.put('/stores/:storeId/theme-code', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ path: themeCodePath, content: z.string().max(100_000) }).parse(req.body);
    if (Buffer.byteLength(body.content, 'utf8') > 100_000) return reply.code(400).send({ error: 'theme_code_too_large' });
    try {
      validateThemeTemplate(body.path, body.content);
    } catch {
      return reply.code(400).send({ error: 'invalid_liquid_template' });
    }
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('store_theme_code').values({ store_id: tenant.storeId, path: body.path, draft_content: body.content })
        .onConflict((conflict) => conflict.columns(['store_id', 'path']).doUpdateSet({ draft_content: body.content, updated_at: new Date() })).execute();
      await audit(trx, tenant, 'storefront.code_saved', 'storefront', tenant.storeId, { path: body.path });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = config.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft || ${JSON.stringify(body)}::jsonb where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.draft_saved', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/design', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const parsed = design.parse(req.body);
    const { initialSections, ...body } = parsed;
    const outcome = await db.transaction().execute(async (trx) => {
      if (body.theme !== 'default') {
        const result = await installTheme(trx, tenant, body.theme);
        if (result !== 'installed' && result !== 'already_installed') return result;
      }
      await sql`update storefronts set draft = jsonb_set(draft, '{design}', ${JSON.stringify(body)}::jsonb)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      if (initialSections) {
        await sql`update storefronts set draft = jsonb_set(draft, '{sections}', ${JSON.stringify(initialSections)}::jsonb, true)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      }
      await audit(trx, tenant, 'storefront.design_saved', 'storefront', tenant.storeId, body);
      return 'saved' as const;
    });
    if (outcome === 'purchase_unavailable') return reply.code(409).send({ error: 'theme_purchase_unavailable' });
    if (outcome === 'unavailable') return reply.code(404).send({ error: 'theme_installation_unavailable' });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/appearance', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const appearance = storefrontAppearance.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{appearance}', ${JSON.stringify(appearance)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.appearance_saved', 'storefront', tenant.storeId, { headingFont: appearance.headingFont, bodyFont: appearance.bodyFont, buttonStyle: appearance.buttonStyle });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/announcement', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = announcement.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{announcement}', ${JSON.stringify(body)}::jsonb)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.announcement_saved', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/sections', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = storefrontSections.parse(req.body);
    if (body.pageHandle) {
      const page = await db.selectFrom('content_pages').select('id').where('store_id', '=', tenant.storeId).where('handle', '=', body.pageHandle).executeTakeFirst();
      if (!page) return reply.code(404).send({ error: 'not_found' });
    }
    await db.transaction().execute(async (trx) => {
      if (body.pageHandle) {
        await sql`update storefronts set draft = jsonb_set(draft, '{pageSections}',
          coalesce(draft->'pageSections', '{}'::jsonb) || jsonb_build_object(${body.pageHandle}, ${JSON.stringify(body.sections)}::jsonb), true)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      } else {
        await sql`update storefronts set draft = jsonb_set(draft, '{sections}', ${JSON.stringify(body.sections)}::jsonb)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      }
      await audit(trx, tenant, body.pageHandle ? 'storefront.page_sections_saved' : 'storefront.sections_saved', 'storefront', tenant.storeId, { pageHandle: body.pageHandle ?? 'home', sectionCount: body.sections.length });
    });
    await removeUnusedStorefrontMedia(db, tenant.storeId);
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/cart-settings', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = cartSettings.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{cartSettings}', ${JSON.stringify(body)}::jsonb, true)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.cart_settings_saved', 'storefront', tenant.storeId, { mode: body.mode });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/catalog-filters', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = catalogFilters.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{catalogFilters}', ${JSON.stringify(body)}::jsonb, true)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.catalog_filters_saved', 'storefront', tenant.storeId, body);
    });
    return { ok: true };
  });
  app.get('/stores/:storeId/storefront/hero-image/:imageId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { imageId } = z.object({ imageId: z.string().uuid() }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array }>`select image_data from storefront_hero_images
      where store_id = ${req.tenant!.storeId}::uuid and id = ${imageId}::uuid
        and (draft->>'heroImageId' = ${imageId} or published->>'heroImageId' = ${imageId})`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { data: Buffer.from(row.image_data).toString('base64') };
  });
  app.get('/stores/:storeId/storefront/logo-image/:imageId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { imageId } = z.object({ imageId: z.string().uuid() }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array }>`select image_data from storefront_logo_images
      where store_id = ${req.tenant!.storeId}::uuid and id = ${imageId}::uuid
        and (draft->>'logoImageId' = ${imageId} or published->>'logoImageId' = ${imageId})`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { data: Buffer.from(row.image_data).toString('base64') };
  });
  app.post('/stores/:storeId/storefront/hero-image', {
    preHandler: requireStore(db, 'themes:manage'), bodyLimit: MAX_IMAGE_BASE64 + 2048,
  }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = imageUploadSchema.parse(req.body);
    let image: Buffer;
    try {
      image = await processImage(body.data);
    } catch (error) {
      if (!(error instanceof InvalidImageError)) throw error;
      req.log.warn({ err: error }, 'Unable to process storefront hero image');
      return reply.code(400).send({ error: 'invalid_image' });
    }
    const id = await db.transaction().execute(async (trx) => {
      await sql`select store_id from storefronts where store_id = ${tenant.storeId}::uuid for update`.execute(trx);
      const inserted = await sql<{ id: string }>`insert into storefront_hero_images (store_id, image_data)
        values (${tenant.storeId}::uuid, ${image}) returning id`.execute(trx);
      const imageId = inserted.rows[0]!.id;
      const fields = { heroImageId: imageId, heroImageAlt: body.alt };
      await sql`update storefronts set draft = draft || ${JSON.stringify(fields)}::jsonb where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.hero_image_saved', 'storefront', tenant.storeId, { imageId });
      return imageId;
    });
    return { id };
  });
  app.post('/stores/:storeId/storefront/logo-image', {
    preHandler: requireStore(db, 'themes:manage'), bodyLimit: MAX_IMAGE_BASE64 + 2048,
  }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = imageUploadSchema.parse(req.body);
    let image: Buffer;
    try {
      image = await processImage(body.data);
    } catch (error) {
      if (!(error instanceof InvalidImageError)) throw error;
      req.log.warn({ err: error }, 'Unable to process storefront logo image');
      return reply.code(400).send({ error: 'invalid_image' });
    }
    const id = await db.transaction().execute(async (trx) => {
      await sql`select store_id from storefronts where store_id = ${tenant.storeId}::uuid for update`.execute(trx);
      const inserted = await sql<{ id: string }>`insert into storefront_logo_images (store_id, image_data)
        values (${tenant.storeId}::uuid, ${image}) returning id`.execute(trx);
      const imageId = inserted.rows[0]!.id;
      await sql`update storefronts set draft = jsonb_set(jsonb_set(draft, '{logoImageId}', ${JSON.stringify(imageId)}::jsonb, true), '{logoImageAlt}', ${JSON.stringify(body.alt)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.logo_image_saved', 'storefront', tenant.storeId, { imageId });
      return imageId;
    });
    return reply.code(201).send({ id });
  });
  app.delete('/stores/:storeId/storefront/logo-image', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft - 'logoImageId' - 'logoImageAlt' where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.logo_image_removed', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.delete('/stores/:storeId/storefront/hero-image', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft - 'heroImageId' - 'heroImageAlt' where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.hero_image_removed', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.post('/stores/:storeId/storefront/publish', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { expectedVersion } = z.object({ expectedVersion: z.number().int().nonnegative().optional() }).strict().parse(req.body ?? {});
    const publishing = await sql<{ enabled: string }>`select value #>> '{}' as enabled from platform_settings where setting_key = 'themes.publishingEnabled'`.execute(db);
    if (publishing.rows[0]?.enabled === 'false') throw Object.assign(new Error('theme_publishing_disabled'), { statusCode: 403 });
    const tenant = req.tenant!;
    const publishedVersion = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('storefronts').select('store_id').where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirstOrThrow();
      const editorConfig = await sql<{ theme_id: string; draft_config: unknown; version: string }>`select c.theme_id::text, c.draft_config, c.version::text from store_theme_editor_configs c join themes t on t.id=c.theme_id join storefronts f on f.store_id=c.store_id
        where c.store_id=${tenant.storeId}::uuid and (t.slug=case coalesce(f.draft #>> '{design,theme}','origin') when 'default' then 'origin' else coalesce(f.draft #>> '{design,theme}','origin') end
          or (t.slug='origin' and not exists (select 1 from themes active where active.slug=coalesce(f.draft #>> '{design,theme}','origin'))))
        order by (t.slug=coalesce(f.draft #>> '{design,theme}','origin')) desc limit 1 for update of c`.execute(trx);
      const editorDraft = editorConfig.rows[0];
      if (expectedVersion !== undefined && expectedVersion !== Number(editorDraft?.version ?? 0)) return null;
      await sql`update storefronts set published = draft, published_at = now() where store_id = ${tenant.storeId}::uuid`.execute(trx);
      if (editorDraft) {
        const nextVersion = Number(editorDraft.version) + 1;
        await trx.updateTable('store_theme_editor_configs').set({ published_config: editorDraft.draft_config, version: nextVersion, published_version: nextVersion, published_at: new Date(), updated_at: new Date() }).where('store_id','=',tenant.storeId).where('theme_id','=',editorDraft.theme_id).execute();
        await trx.insertInto('store_theme_editor_revisions').values({ store_id: tenant.storeId, theme_id: editorDraft.theme_id, revision_number: nextVersion, config: editorDraft.draft_config, revision_type: 'published', description: 'Published theme', created_by: tenant.userId }).execute();
      }
      await sql`update store_theme_code set published_content = draft_content, updated_at = now()
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.published', 'storefront', tenant.storeId);
      return editorDraft ? Number(editorDraft.version) + 1 : 0;
    });
    if (publishedVersion === null) return reply.code(409).send({ error: 'theme_revision_conflict' });
    await removeUnusedStorefrontMedia(db, tenant.storeId);
    return { ok: true, version: publishedVersion };
  });
};

export const publicStorefrontRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/domains/:hostname', async (req, reply) => {
    const { hostname } = z.object({ hostname:z.string().trim().toLowerCase().min(3).max(253).regex(/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/) }).parse(req.params);
    const domain = await db.selectFrom('store_domains as d').innerJoin('stores as s','s.id','d.store_id')
      .select(['s.slug','s.id']).where('d.hostname','=',hostname).where('d.status','=','verified').where('s.status','=','active').executeTakeFirst();
    if (!domain || !await canStoreOperate(db,domain.id)) return reply.code(404).send({ error:'domain_not_found' });
    return { slug:domain.slug };
  });

  app.post('/public/stores/:slug/newsletter', { config: { rateLimit: { max: 8, timeWindow: '1 hour' } } }, async (req, reply) => {
    const params = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/) }).safeParse(req.params);
    const body = z.object({ email: z.string().trim().email().max(254) }).safeParse(req.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'invalid_subscription' });
    const store = await sql<{ id: string }>`select s.id from stores s join storefronts f on f.store_id=s.id
      where s.slug=${params.data.slug} and s.status='active' and f.published is not null`.execute(db);
    const found = store.rows[0];
    if (!found || !(await canStoreOperate(db, found.id))) return reply.code(404).send({ error: 'not_found' });
    await sql`insert into customers (store_id, email, accepts_marketing)
      values (${found.id}::uuid, ${body.data.email.toLowerCase()}, true)
      on conflict (store_id, lower(email)) where email is not null
      do update set accepts_marketing=true, updated_at=now()`.execute(db);
    return reply.code(202).send({ ok: true });
  });

  app.get('/public/stores/:slug/products/:handle/assets/:assetId', async (req, reply) => {
    const { slug, handle, assetId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), assetId: z.string().uuid() }).parse(req.params);
    const asset = await sql<{ object_key: string }>`select a.object_key from product_assets a
      join products p on p.id = a.product_id and p.store_id = a.store_id
      join stores s on s.id = a.store_id join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null and p.status = 'active' and p.handle = ${handle}
        and a.id = ${assetId}::uuid and a.status = 'ready'
        and ((a.asset_type = 'video' and p.seo->>'videoAssetId' = a.id::text) or (a.asset_type = 'model' and p.seo->>'modelAssetId' = a.id::text))`.execute(db);
    if (!asset.rows[0]) return reply.code(404).send({ error: 'not_found' });
    const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    try {
      const [url] = await google.bucket.file(asset.rows[0].object_key).getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000, version: 'v4' });
      return reply.redirect(url, 307);
    } catch (error) { req.log.error({ err: error, assetId }, 'Product media read link could not be created'); return reply.code(503).send({ error: 'google_storage_signing_failed' }); }
  });
  app.get('/public/stores/:slug/products/:handle/image/:imageId', async (req, reply) => {
    const { slug, handle, imageId } = z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,63}$/),
      handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      imageId: z.string().uuid(),
    }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array | null; object_key: string | null }>`select i.image_data, i.object_key from (
      select image_data, object_key, id, store_id, product_id from product_images where status='ready'
      union all select image_data, object_key, id, store_id, product_id from product_variant_images
    ) i
      join products p on p.id = i.product_id and p.store_id = i.store_id
      join stores s on s.id = p.store_id
      join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null
        and p.status = 'active' and p.handle = ${handle} and i.id = ${imageId}::uuid`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (row.object_key) {
      const google = getGoogleStorage(); if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
      return reply.type('image/webp').header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(row.object_key).createReadStream());
    }
    if (!row.image_data) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/hero-image/:imageId', async (req, reply) => {
    const { slug, imageId } = z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,63}$/), imageId: z.string().uuid(),
    }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',imageId).where('m.usage','=','hero').where('m.status','=','ready').where(sql<boolean>`f.published->>'heroImageId' = m.id::text`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (media && google) return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
    const result = await sql<{ image_data: Uint8Array }>`
      select i.image_data from storefront_hero_images i
      join stores s on s.id = i.store_id
      join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and i.id = ${imageId}::uuid
        and f.published->>'heroImageId' = i.id::text`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/logo-image/:imageId', async (req, reply) => {
    const { slug, imageId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), imageId: z.string().uuid() }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',imageId).where('m.usage','=','logo').where('m.status','=','ready').where(sql<boolean>`f.published->>'logoImageId' = m.id::text`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (media && google) return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
    const result = await sql<{ image_data: Uint8Array }>`
      select i.image_data from storefront_logo_images i
      join stores s on s.id = i.store_id join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and i.id = ${imageId}::uuid
        and f.published->>'logoImageId' = i.id::text`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/media/:assetId', async (req, reply) => {
    const { slug, assetId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), assetId: z.string().uuid() }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type','m.size_bytes']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',assetId).where('m.usage','in',['section','hero','logo']).where('m.status','=','ready')
      .where(sql<boolean>`f.published is not null and f.published::text like ${`%${assetId}%`}`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (!media || !google) return reply.code(404).send({ error: 'not_found' });
    const size = Number(media.size_bytes);
    const range = req.headers.range ? mediaRange(req.headers.range, size) : undefined;
    reply.header('Accept-Ranges', 'bytes');
    if (range === null) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable')
      .header('Content-Length', range ? range.end - range.start + 1 : size)
      .header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream(range));
  });
  app.get('/public/stores/:slug/collections/:handle/image', async (req, reply) => {
    const { slug, handle } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), handle: z.string().max(120) }).parse(req.params);
    const media = await db.selectFrom('collections as c').innerJoin('stores as s','s.id','c.store_id').innerJoin('storefront_media_assets as m',(join) => join.onRef('m.id','=','c.image_asset_id').onRef('m.store_id','=','c.store_id'))
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('c.handle','=',handle).where('c.status','=','active').where('m.status','=','ready').executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (!media || !google) return reply.code(404).send({ error: 'not_found' });
    return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
  });
  app.get('/public/stores/:slug', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/) }).parse(req.params);
    const store = await sql<{ id: string; name: string; currency: string; country: string | null; published: unknown }>`
      select s.id, s.name, s.currency, s.country, f.published from stores s join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null`.execute(db);
    const found = store.rows[0];
    if (!found) return reply.code(404).send({ error: 'not_found' });
    if (!(await canStoreOperate(db, found.id))) return reply.code(404).send({ error: 'store_unavailable' });
    const subscription = await db.selectFrom('platform_subscriptions as sub').innerJoin('platform_subscription_plans as plan','plan.id','sub.plan_id')
      .select(['sub.status','sub.current_period_end','plan.slug as plan_slug']).where('sub.store_id','=',found.id).executeTakeFirst();
    const canRemoveBranding = subscription?.status === 'active' && (!subscription.current_period_end || subscription.current_period_end > new Date()) && subscription.plan_slug !== 'free-trial';
    const publishedTheme = enforceSnapShopBranding(publicMediaPaths(found.published, slug), canRemoveBranding) as Record<string, unknown>;
    const installedWishlist = await db.selectFrom('store_app_installations as installation')
      .innerJoin('platform_apps as app', 'app.id', 'installation.app_id').select('installation.id')
      .where('installation.store_id', '=', found.id).where('installation.status', '=', 'installed')
      .where('installation.uninstalled_at', 'is', null).where('app.slug', '=', 'wishlist').executeTakeFirst();
    const embeds = z.array(z.object({ appId: z.string(), enabled: z.boolean() })).safeParse(publishedTheme.themeAppEmbeds ?? []);
    publishedTheme.wishlistAvailable = Boolean(installedWishlist);
    publishedTheme.wishlistEmbed = Boolean(installedWishlist && embeds.success && embeds.data.some(item => item.appId === 'wishlist' && item.enabled));
    delete publishedTheme.themeAppEmbeds;
    const products = await sql<{
      id: string; title: string; handle: string; description: string; seo: Record<string,unknown>; video_asset_id: string | null; model_asset_id: string | null; product_type: 'physical' | 'digital'; vendor: string | null; tags: string[];
      price_cents: string | null; image_id: string | null; image_alt: string | null;
      variants: { id: string; title: string; sku: string | null; price_cents: string; compare_at_price_cents: string | null; options: Record<string, string>; available: number; image_id: string | null; image_alt: string | null }[];
      images: { id: string; alt: string; position: number }[];
    }>`
      select p.id::text as id, p.title, p.handle, p.description, p.seo,
        (select a.id::text from product_assets a where a.product_id=p.id and a.store_id=p.store_id and a.asset_type='video' and a.status='ready' and p.seo->>'videoAssetId'=a.id::text limit 1) as video_asset_id,
        (select a.id::text from product_assets a where a.product_id=p.id and a.store_id=p.store_id and a.asset_type='model' and a.status='ready' and p.seo->>'modelAssetId'=a.id::text limit 1) as model_asset_id,
        p.product_type, p.vendor, p.tags, min(v.price_cents)::text as price_cents,
        i.id::text as image_id, i.alt as image_alt,
        coalesce((select jsonb_agg(jsonb_build_object(
          'id', pv.id::text, 'title', pv.title, 'sku', pv.sku, 'price_cents', pv.price_cents::text,
          'compare_at_price_cents', pv.compare_at_price_cents::text, 'options', pv.options,
          'available', case when p.product_type = 'digital' then 999 else coalesce((select sum(il.available) from inventory_levels il where il.variant_id = pv.id and il.store_id = p.store_id), 0) end,
          'image_id', pvi.id::text, 'image_alt', pvi.alt
        ) order by pv.position, pv.created_at) from product_variants pv left join product_variant_images pvi on pvi.variant_id = pv.id and pvi.store_id = pv.store_id where pv.product_id = p.id and pv.store_id = p.store_id), '[]'::jsonb) as variants,
        coalesce((select jsonb_agg(jsonb_build_object('id', pi.id::text, 'alt', pi.alt, 'position', pi.position) order by pi.position) from product_images pi where pi.product_id = p.id and pi.store_id = p.store_id), '[]'::jsonb) as images
      from products p left join product_variants v on v.product_id = p.id and v.store_id = p.store_id
      left join lateral (select pi.id, pi.alt from product_images pi where pi.product_id = p.id and pi.store_id = p.store_id and pi.position = 0 limit 1) i on true
      where p.store_id = ${found.id}::uuid and p.status = 'active'
      group by p.id, i.id, i.alt order by p.created_at desc limit 100`.execute(db);
    const pages = await db.selectFrom('content_pages').select(['handle', 'published_title as title'])
      .where('store_id', '=', found.id).where('published_at', 'is not', null).orderBy('published_title').execute();
    const navigation = await db.selectFrom('store_navigation_menus').select('items').where('store_id','=',found.id).where('location','=','main').where('is_primary','=',true).executeTakeFirst();
    const collections = await sql<{ id: string; title: string; handle: string; description: string; image_asset_id: string | null; product_handles: string[] }>`select c.id::text, c.title, c.handle, c.description, c.image_asset_id::text as image_asset_id,
      coalesce(jsonb_agg(p.handle order by cp.position) filter (where p.id is not null), '[]'::jsonb) as product_handles
      from collections c left join collection_products cp on cp.collection_id = c.id and cp.store_id = c.store_id
      left join products p on p.id = cp.product_id and p.store_id = cp.store_id and p.status = 'active'
      where c.store_id = ${found.id}::uuid and c.status = 'active'
      group by c.id order by c.title`.execute(db);
    const policies = await db.selectFrom('store_policies').select(['handle', 'published_title as title'])
      .where('store_id', '=', found.id).where('published_at', 'is not', null).where('show_in_footer', '=', true).orderBy('published_title').execute();
    const contact = await db.selectFrom('store_contact_details').select(['email', 'phone', 'address'])
      .where('store_id', '=', found.id).where('show_on_storefront', '=', true).executeTakeFirst();
    const code = await db.selectFrom('store_theme_code').select(['path', 'published_content'])
      .where('store_id', '=', found.id).where('published_content', 'is not', null).execute();
    const customHtml = code.length === 0 ? null : await renderLiquidStorefront(
      Object.fromEntries(code.map((item) => [item.path, item.published_content!])),
      {
        shop: { name: found.name, slug, currency: found.currency.trim() },
        theme: publishedTheme,
        products: products.rows.map((product) => ({
          ...product,
          price: product.price_cents === null ? 'Price unavailable' : `${(Number(product.price_cents) / 100).toFixed(2)} ${found.currency.trim()}`,
        })),
        pages,
        policies,
      },
    );
    return { name: found.name, currency: found.currency, country: found.country, theme: publishedTheme, navigation: navigation?.items ?? [], products: products.rows, collections: collections.rows.map((collection) => ({ ...collection, image_url: collection.image_asset_id ? `/shop/${encodeURIComponent(slug)}/collections/${encodeURIComponent(collection.handle)}/image` : null })), pages, policies, contact: contact ?? null, custom_html: customHtml };
  });
};
=======
import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { renderLiquidStorefront, THEME_CODE_STARTER, validateThemeTemplate } from '../storefront-liquid.js';
import { canStoreOperate } from '../subscriptions/access.js';
import { imageUploadSchema, InvalidImageError, MAX_IMAGE_BASE64, processImage } from '../image-upload.js';
import { audit, requireStore } from '../tenant.js';
import { installTheme } from './theme-installations.js';
import { getGoogleStorage } from '../google-storage.js';
import { mediaRange } from '../media-range.js';

const config = z.object({ headline: z.string().trim().min(1).max(120), description: z.string().max(1000) });
const announcement = z.object({ text: z.string().trim().max(180), motion: z.enum(['still', 'scroll']) });
const storefrontAppearance = z.object({
  headingFont: z.enum(['serif','sans','display','grotesk','rounded','mono']), bodyFont: z.enum(['sans','serif','rounded','mono']),
  bodySize: z.number().int().min(12).max(20), headingScale: z.number().int().min(80).max(150),
  textColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), buttonTextColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  buttonStyle: z.enum(['solid','outline','pill']), buttonRadius: z.number().int().min(0).max(40),
  headerLayout: z.enum(['logo-left','logo-center','stacked']), headerHeight: z.number().int().min(56).max(104), headerBorder: z.boolean(), showSearch: z.boolean(), showBag: z.boolean(), showAccount: z.boolean(),
  letterSpacing: z.number().min(-1).max(4).optional(), lineHeight: z.number().min(100).max(200).optional(),
  logoWidth: z.number().min(40).max(300).optional(), mobileLogoUrl: z.string().max(2048).optional(), faviconUrl: z.string().max(2048).optional(),
  pageWidth: z.number().min(1000).max(1600).optional(), gridGap: z.number().min(0).max(64).optional(), sectionSpacing: z.number().min(0).max(100).optional(),
  buttonBorder: z.number().min(0).max(5).optional(), cardRadius: z.number().min(0).max(40).optional(), cardShadow: z.number().min(0).max(100).optional(),
  cardAspectRatio: z.enum(['adapt', 'portrait', 'square']).optional(), quickAdd: z.boolean().optional(), hoverZoom: z.boolean().optional(),
  showCurrencyCode: z.boolean().optional(), customCss: z.string().max(10000).optional(),
  predictiveSearch: z.boolean().optional(), searchShowVendor: z.boolean().optional(), searchShowPrice: z.boolean().optional(),
  colorSchemes: z.array(z.object({
    id: z.string().uuid(), name: z.string().trim().max(60), background: z.string().regex(/^#[0-9a-f]{6}$/i),
    text: z.string().regex(/^#[0-9a-f]{6}$/i), accent: z.string().regex(/^#[0-9a-f]{6}$/i), buttonText: z.string().regex(/^#[0-9a-f]{6}$/i),
  }).strict()).max(8).optional(),
}).strict();
const cartSettings = z.object({
  mode: z.enum(['page', 'drawer', 'popout']),
  drawerPosition: z.enum(['left', 'right']),
  openAnimation: z.enum(['slide', 'fade', 'none']),
  overlay: z.boolean(), autoOpenAfterAdd: z.boolean(), continueShopping: z.boolean(),
  showDiscountField: z.boolean(), showPayPalCheckout: z.boolean().default(false), showShippingEstimate: z.boolean(), showFreeShippingProgress: z.boolean(),
  showRecommendations: z.boolean(), showQuantityControls: z.boolean(),
  checkoutButtonStyle: z.enum(['primary', 'outline']),
}).strict();
const catalogFilters = z.object({ layout: z.enum(['collapsible','inline','sidebar']), filters: z.array(z.enum(['vendor','type','category','availability','size','color','price'])).max(7), showSort: z.boolean() }).strict();
// Use the same field validation for standalone settings routes and versioned saves.
export const editorStorefrontSettings = z.object({
  design: z.object({
    theme: z.literal('fashion-snapshop'),
    layout: z.enum(['editorial-luxe', 'bold-streetwear', 'modern-boutique']),
  }).strict(),
  appearance: storefrontAppearance,
  cartSettings,
  catalogFilters,
});

const storefrontSection = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  type: z.enum(['announcement', 'header', 'menu', 'hero', 'slideshow', 'featured-products', 'collection-grid', 'collection-list', 'fashion-categories', 'rich-text', 'image-text', 'video', 'image-gallery', 'benefits', 'faq', 'testimonials', 'promotional-banner', 'logo-showcase', 'socials', 'footer']),
  enabled: z.boolean(),
  blocks: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    type: z.literal('link'),
    enabled: z.boolean(),
    settings: z.object({ label: z.string().max(100), href: z.string().max(2000) }).strict(),
  }).strict()).max(20).optional(),
  // Section settings include pixel dimensions such as hero height (620px),
  // alongside small counts and speeds. A 0–100 ceiling rejects valid theme presets.
  settings: z.record(z.string(), z.union([z.string().max(2000), z.number().finite().min(0).max(2000), z.boolean()])).default({}),
}).strict();
const storefrontSections = z.object({ sections: z.array(storefrontSection).max(30), pageHandle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120).nullable().optional() }).refine(
  ({ sections }) => new Set(sections.map(({ id }) => id)).size === sections.length,
  { message: 'section_ids_must_be_unique' },
);
function publicMediaPaths(value: unknown, slug: string): unknown {
  if (typeof value === 'string') return value.replace(/\/online-store\/editor\/media\/([0-9a-f-]{36})/gi, `/shop/${encodeURIComponent(slug)}/media/$1`);
  if (Array.isArray(value)) return value.map((item) => publicMediaPaths(item, slug));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, publicMediaPaths(item, slug)]));
  return value;
}
function enforceSnapShopBranding(value: unknown, canRemoveBranding: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => enforceSnapShopBranding(item, canRemoveBranding));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const result = Object.fromEntries(Object.entries(record).map(([key, item]) => [key, enforceSnapShopBranding(item, canRemoveBranding)]));
  if (!canRemoveBranding && record.type === 'footer' && record.settings && typeof record.settings === 'object' && !Array.isArray(record.settings)) {
    result.settings = { ...(record.settings as Record<string, unknown>), showPoweredBy: true };
  }
  return result;
}
// Only known renderer types can be selected. installTheme also checks publication and purchase.
const design = z.union([
  z.object({
    theme: z.enum(['luxious', 'atelier-beauty', 'techline', 'paperform', 'haven', 'freshmarket']),
    initialSections: z.array(storefrontSection).max(30).optional(),
  }).strict(),
  z.object({
    theme: z.literal('hyperion'), layout: z.enum(['home-1', 'home-2', 'home-3']),
    initialSections: z.array(storefrontSection).max(30).optional(),
  }).strict(),
  z.object({ theme: z.literal('default'), initialSections: z.array(storefrontSection).max(30).optional() }).strict(),
  z.object({ theme: z.literal('fashion-snapshop'), layout: z.enum(['editorial-luxe','bold-streetwear','modern-boutique']), initialSections: z.array(storefrontSection).max(30).optional() }).strict(),
]);
const themeCodePath = z.enum(['layout/theme.liquid', 'templates/index.liquid', 'assets/theme.css']);
const mediaUploadInput = z.object({
  usage: z.enum(['hero','logo','section']), mediaType: z.enum(['image','video']),
  fileName: z.string().trim().min(1).max(180), contentType: z.string().trim().max(120),
  sizeBytes: z.number().int().positive(), alt: z.string().trim().max(160).default(''),
});

async function removeUnusedImages(db: Db, storeId: string) {
  await sql`delete from storefront_hero_images
    where store_id = ${storeId}::uuid
      and id::text is distinct from (select draft->>'heroImageId' from storefronts where store_id = ${storeId}::uuid)
      and id::text is distinct from (select published->>'heroImageId' from storefronts where store_id = ${storeId}::uuid)`.execute(db);
  await sql`delete from storefront_logo_images
    where store_id = ${storeId}::uuid
      and id::text is distinct from (select draft->>'logoImageId' from storefronts where store_id = ${storeId}::uuid)
      and id::text is distinct from (select published->>'logoImageId' from storefronts where store_id = ${storeId}::uuid)`.execute(db);
}

async function removeUnusedStorefrontMedia(db: Db, storeId: string) {
  const store = (await sql<{ draft: unknown; published: unknown }>`select draft, published from storefronts where store_id = ${storeId}::uuid`.execute(db)).rows[0];
  if (!store) return;
  const draft = JSON.stringify(store.draft ?? {}); const published = JSON.stringify(store.published ?? {});
  const collectionImages = new Set((await db.selectFrom('collections').select('image_asset_id').where('store_id','=',storeId).where('image_asset_id','is not',null).execute()).map((item) => item.image_asset_id));
  const media = await db.selectFrom('storefront_media_assets').select(['id','object_key','usage','collection_id']).where('store_id','=',storeId).execute();
  const unused = media.filter((item) => {
    if (item.usage === 'collection') return !collectionImages.has(item.id);
    if (item.usage === 'hero') return !draft.includes(`"heroImageId":"${item.id}"`) && !published.includes(`"heroImageId":"${item.id}"`);
    if (item.usage === 'logo') return !draft.includes(`"logoImageId":"${item.id}"`) && !published.includes(`"logoImageId":"${item.id}"`);
    return !draft.includes(item.id) && !published.includes(item.id);
  });
  if (!unused.length) return;
  // An asset absent from the active layout may still belong to a private
  // library, another installed design, or a revision the merchant can restore.
  const deleted = await sql<{ object_key: string }>`
    delete from storefront_media_assets a
    where a.store_id = ${storeId}::uuid and a.status = 'ready'
      and a.id in (${sql.join(unused.map(item => item.id))})
      and not exists (select 1 from storefronts s where s.store_id = a.store_id
        and (strpos(s.draft::text, a.id::text) > 0 or strpos(s.published::text, a.id::text) > 0))
      and not exists (select 1 from store_theme_editor_configs c where c.store_id = a.store_id
        and (strpos(c.draft_config::text, a.id::text) > 0 or strpos(c.published_config::text, a.id::text) > 0))
      and not exists (select 1 from store_theme_editor_revisions r where r.store_id = a.store_id
        and strpos(r.config::text, a.id::text) > 0)
    returning object_key`.execute(db);
  if (!deleted.rows.length) return;
  const google = getGoogleStorage();
  if (google) await Promise.all(deleted.rows.map((item) => google.bucket.file(item.object_key).delete({ ignoreNotFound:true }).catch(() => {})));
}

export const storefrontManagementRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/storefront', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const result = await sql<{ draft: unknown; published: unknown; published_at: Date | null }>`
      select draft, published, published_at from storefronts where store_id = ${req.tenant!.storeId}::uuid`.execute(db);
    return result.rows[0];
  });
  app.get('/stores/:storeId/theme-code', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const records = await db.selectFrom('store_theme_code').select(['path', 'draft_content', 'published_content'])
      .where('store_id', '=', req.tenant!.storeId).execute();
    return { items: Object.entries(THEME_CODE_STARTER).map(([path, starter]) => {
      const record = records.find((item) => item.path === path);
      return {
        path,
        draft: record?.draft_content ?? starter,
        published: record?.published_content ?? null,
        changed: Boolean(record && record.draft_content !== record.published_content),
      };
    }) };
  });
  app.post('/stores/:storeId/storefront/media/upload-url', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const body = mediaUploadInput.parse(req.body); const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const ext = body.fileName.split('.').pop()?.toLowerCase() ?? '';
    const imageTypes: Record<string,string> = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp' };
    const videoTypes: Record<string,string> = { mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime' };
    const validType = (body.mediaType === 'image' ? imageTypes : videoTypes)[ext];
    if (!validType || validType !== body.contentType || (body.mediaType === 'image' ? body.sizeBytes > 3 * 1024 * 1024 : body.sizeBytes > 500 * 1024 * 1024)) {
      return reply.code(400).send({ error: body.mediaType === 'image' ? 'unsupported_image_file' : 'unsupported_video_file' });
    }
    const id = crypto.randomUUID(); const safeName = body.fileName.replace(/[^a-zA-Z0-9._()-]+/g, '_').slice(0, 180);
    const objectKey = `stores/${tenant.storeId}/storefront/${body.usage}/${id}.${ext}`;
    await db.insertInto('storefront_media_assets').values({ id, store_id: tenant.storeId, collection_id: null, usage: body.usage, media_type: body.mediaType, object_key: objectKey, file_name: safeName, content_type: body.contentType, size_bytes: body.sizeBytes, alt: body.alt, status: 'uploading' }).execute();
    try {
      const [uploadUrl] = await google.bucket.file(objectKey).getSignedUrl({ action: 'write', contentType: body.contentType, expires: Date.now() + 15 * 60 * 1000, version: 'v4' });
      return reply.code(201).send({ assetId: id, uploadUrl, contentType: body.contentType });
    } catch (error) {
      await db.deleteFrom('storefront_media_assets').where('id', '=', id).where('store_id', '=', tenant.storeId).execute();
      req.log.error({ err: error, assetId: id }, 'Google Cloud Storage could not sign the storefront media upload');
      return reply.code(503).send({ error: 'google_storage_signing_failed' });
    }
  });
  app.post('/stores/:storeId/storefront/media/:assetId/complete', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const { assetId } = z.object({ assetId: z.string().uuid() }).parse(req.params); const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const asset = await db.selectFrom('storefront_media_assets').selectAll().where('id', '=', assetId).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!asset || asset.status !== 'uploading') return reply.code(404).send({ error: 'not_found' });
    const file = google.bucket.file(asset.object_key);
    try {
      const [metadata] = await file.getMetadata();
      if (Number(metadata.size) !== Number(asset.size_bytes) || metadata.contentType !== asset.content_type) return reply.code(400).send({ error: 'uploaded_asset_validation_failed' });
      if (asset.media_type === 'image') {
        const [raw] = await file.download();
        let optimized: Buffer;
        try { optimized = await processImage(raw.toString('base64')); }
        catch (error) { if (error instanceof InvalidImageError) return reply.code(400).send({ error: 'invalid_image' }); throw error; }
        await file.save(optimized, { resumable: false, metadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
        await db.updateTable('storefront_media_assets').set({ status: 'ready', content_type: 'image/webp', size_bytes: optimized.length }).where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
      } else await db.updateTable('storefront_media_assets').set({ status: 'ready' }).where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
      if (asset.usage === 'hero' || asset.usage === 'logo') {
        const key = asset.usage === 'hero' ? 'heroImageId' : 'logoImageId'; const altKey = asset.usage === 'hero' ? 'heroImageAlt' : 'logoImageAlt';
        await db.transaction().execute(async (trx) => {
          await sql`update storefronts set draft = jsonb_set(jsonb_set(draft, ${`{${key}}`}, ${JSON.stringify(assetId)}::jsonb, true), ${`{${altKey}}`}, ${JSON.stringify(asset.alt)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
          await audit(trx, tenant, `storefront.${asset.usage}_uploaded`, 'storefront', tenant.storeId, { assetId, fileName: asset.file_name, contentType: asset.media_type === 'image' ? 'image/webp' : asset.content_type });
        });
      } else await audit(db, tenant, 'storefront.media_uploaded', 'storefront', tenant.storeId, { assetId, fileName: asset.file_name, mediaType: asset.media_type });
      return reply.code(201).send({ ok: true, asset: { id: assetId, usage: asset.usage, mediaType: asset.media_type, fileName: asset.file_name, contentType: asset.media_type === 'image' ? 'image/webp' : asset.content_type, alt: asset.alt, url: `/online-store/editor/media/${assetId}` } });
    } catch (error) { req.log.error({ err: error, assetId }, 'Storefront media could not be verified in Google Cloud Storage'); return reply.code(502).send({ error: 'uploaded_asset_verification_failed' }); }
  });
  app.get('/stores/:storeId/storefront/media', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const { mediaType, query } = z.object({ mediaType: z.enum(['image', 'video']), query: z.string().trim().max(120).default('') }).parse(req.query);
    const items = await db.selectFrom('storefront_media_assets').select(['id','file_name','alt'])
      .where('store_id', '=', req.tenant!.storeId).where('status', '=', 'ready').where('media_type', '=', mediaType)
      .where('usage', 'in', ['hero', 'logo', 'section'])
      .$if(Boolean(query), builder => builder.where(sql<boolean>`strpos(lower(file_name), lower(${query})) > 0`))
      .orderBy('created_at', 'desc').limit(60).execute();
    return { items: items.map(item => ({ id: item.id, name: item.file_name, alt: item.alt, url: '/online-store/editor/media/' + item.id })) };
  });
  app.get('/stores/:storeId/storefront/media/:assetId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!; const { assetId } = z.object({ assetId: z.string().uuid() }).parse(req.params); const google = getGoogleStorage();
    const asset = await db.selectFrom('storefront_media_assets').select(['object_key','content_type']).where('id', '=', assetId).where('store_id', '=', tenant.storeId).where('status', '=', 'ready').executeTakeFirst();
    if (!asset || !google) return reply.code(asset ? 503 : 404).send({ error: asset ? 'google_storage_not_configured' : 'not_found' });
    const [url] = await google.bucket.file(asset.object_key).getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000, version: 'v4' });
    return { url, contentType: asset.content_type };
  });
  app.put('/stores/:storeId/theme-code', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ path: themeCodePath, content: z.string().max(100_000) }).parse(req.body);
    if (Buffer.byteLength(body.content, 'utf8') > 100_000) return reply.code(400).send({ error: 'theme_code_too_large' });
    try {
      validateThemeTemplate(body.path, body.content);
    } catch {
      return reply.code(400).send({ error: 'invalid_liquid_template' });
    }
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('store_theme_code').values({ store_id: tenant.storeId, path: body.path, draft_content: body.content })
        .onConflict((conflict) => conflict.columns(['store_id', 'path']).doUpdateSet({ draft_content: body.content, updated_at: new Date() })).execute();
      await audit(trx, tenant, 'storefront.code_saved', 'storefront', tenant.storeId, { path: body.path });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = config.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft || ${JSON.stringify(body)}::jsonb where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.draft_saved', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/design', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const parsed = design.parse(req.body);
    const { initialSections, ...body } = parsed;
    const outcome = await db.transaction().execute(async (trx) => {
      if (body.theme !== 'default') {
        const result = await installTheme(trx, tenant, body.theme);
        if (result !== 'installed' && result !== 'already_installed') return result;
      }
      await sql`update storefronts set draft = jsonb_set(draft, '{design}', ${JSON.stringify(body)}::jsonb)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      if (initialSections) {
        await sql`update storefronts set draft = jsonb_set(draft, '{sections}', ${JSON.stringify(initialSections)}::jsonb, true)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      }
      await audit(trx, tenant, 'storefront.design_saved', 'storefront', tenant.storeId, body);
      return 'saved' as const;
    });
    if (outcome === 'purchase_unavailable') return reply.code(409).send({ error: 'theme_purchase_unavailable' });
    if (outcome === 'unavailable') return reply.code(404).send({ error: 'theme_installation_unavailable' });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/appearance', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const appearance = storefrontAppearance.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{appearance}', ${JSON.stringify(appearance)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.appearance_saved', 'storefront', tenant.storeId, { headingFont: appearance.headingFont, bodyFont: appearance.bodyFont, buttonStyle: appearance.buttonStyle });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/announcement', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = announcement.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{announcement}', ${JSON.stringify(body)}::jsonb)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.announcement_saved', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/sections', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = storefrontSections.parse(req.body);
    if (body.pageHandle) {
      const page = await db.selectFrom('content_pages').select('id').where('store_id', '=', tenant.storeId).where('handle', '=', body.pageHandle).executeTakeFirst();
      if (!page) return reply.code(404).send({ error: 'not_found' });
    }
    await db.transaction().execute(async (trx) => {
      if (body.pageHandle) {
        await sql`update storefronts set draft = jsonb_set(draft, '{pageSections}',
          coalesce(draft->'pageSections', '{}'::jsonb) || jsonb_build_object(${body.pageHandle}, ${JSON.stringify(body.sections)}::jsonb), true)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      } else {
        await sql`update storefronts set draft = jsonb_set(draft, '{sections}', ${JSON.stringify(body.sections)}::jsonb)
          where store_id = ${tenant.storeId}::uuid`.execute(trx);
      }
      await audit(trx, tenant, body.pageHandle ? 'storefront.page_sections_saved' : 'storefront.sections_saved', 'storefront', tenant.storeId, { pageHandle: body.pageHandle ?? 'home', sectionCount: body.sections.length });
    });
    await removeUnusedStorefrontMedia(db, tenant.storeId);
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/cart-settings', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = cartSettings.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{cartSettings}', ${JSON.stringify(body)}::jsonb, true)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.cart_settings_saved', 'storefront', tenant.storeId, { mode: body.mode });
    });
    return { ok: true };
  });
  app.put('/stores/:storeId/storefront/catalog-filters', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    const body = catalogFilters.parse(req.body);
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = jsonb_set(draft, '{catalogFilters}', ${JSON.stringify(body)}::jsonb, true)
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'storefront.catalog_filters_saved', 'storefront', tenant.storeId, body);
    });
    return { ok: true };
  });
  app.get('/stores/:storeId/storefront/hero-image/:imageId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { imageId } = z.object({ imageId: z.string().uuid() }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array }>`select image_data from storefront_hero_images
      where store_id = ${req.tenant!.storeId}::uuid and id = ${imageId}::uuid
        and (draft->>'heroImageId' = ${imageId} or published->>'heroImageId' = ${imageId})`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { data: Buffer.from(row.image_data).toString('base64') };
  });
  app.get('/stores/:storeId/storefront/logo-image/:imageId', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { imageId } = z.object({ imageId: z.string().uuid() }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array }>`select image_data from storefront_logo_images
      where store_id = ${req.tenant!.storeId}::uuid and id = ${imageId}::uuid
        and (draft->>'logoImageId' = ${imageId} or published->>'logoImageId' = ${imageId})`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return { data: Buffer.from(row.image_data).toString('base64') };
  });
  app.post('/stores/:storeId/storefront/hero-image', {
    preHandler: requireStore(db, 'themes:manage'), bodyLimit: MAX_IMAGE_BASE64 + 2048,
  }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = imageUploadSchema.parse(req.body);
    let image: Buffer;
    try {
      image = await processImage(body.data);
    } catch (error) {
      if (!(error instanceof InvalidImageError)) throw error;
      req.log.warn({ err: error }, 'Unable to process storefront hero image');
      return reply.code(400).send({ error: 'invalid_image' });
    }
    const id = await db.transaction().execute(async (trx) => {
      await sql`select store_id from storefronts where store_id = ${tenant.storeId}::uuid for update`.execute(trx);
      const inserted = await sql<{ id: string }>`insert into storefront_hero_images (store_id, image_data)
        values (${tenant.storeId}::uuid, ${image}) returning id`.execute(trx);
      const imageId = inserted.rows[0]!.id;
      const fields = { heroImageId: imageId, heroImageAlt: body.alt };
      await sql`update storefronts set draft = draft || ${JSON.stringify(fields)}::jsonb where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.hero_image_saved', 'storefront', tenant.storeId, { imageId });
      return imageId;
    });
    return { id };
  });
  app.post('/stores/:storeId/storefront/logo-image', {
    preHandler: requireStore(db, 'themes:manage'), bodyLimit: MAX_IMAGE_BASE64 + 2048,
  }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = imageUploadSchema.parse(req.body);
    let image: Buffer;
    try {
      image = await processImage(body.data);
    } catch (error) {
      if (!(error instanceof InvalidImageError)) throw error;
      req.log.warn({ err: error }, 'Unable to process storefront logo image');
      return reply.code(400).send({ error: 'invalid_image' });
    }
    const id = await db.transaction().execute(async (trx) => {
      await sql`select store_id from storefronts where store_id = ${tenant.storeId}::uuid for update`.execute(trx);
      const inserted = await sql<{ id: string }>`insert into storefront_logo_images (store_id, image_data)
        values (${tenant.storeId}::uuid, ${image}) returning id`.execute(trx);
      const imageId = inserted.rows[0]!.id;
      await sql`update storefronts set draft = jsonb_set(jsonb_set(draft, '{logoImageId}', ${JSON.stringify(imageId)}::jsonb, true), '{logoImageAlt}', ${JSON.stringify(body.alt)}::jsonb, true) where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.logo_image_saved', 'storefront', tenant.storeId, { imageId });
      return imageId;
    });
    return reply.code(201).send({ id });
  });
  app.delete('/stores/:storeId/storefront/logo-image', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft - 'logoImageId' - 'logoImageAlt' where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.logo_image_removed', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.delete('/stores/:storeId/storefront/hero-image', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const tenant = req.tenant!;
    await db.transaction().execute(async (trx) => {
      await sql`update storefronts set draft = draft - 'heroImageId' - 'heroImageAlt' where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.hero_image_removed', 'storefront', tenant.storeId);
    });
    return { ok: true };
  });
  app.post('/stores/:storeId/storefront/publish', { preHandler: requireStore(db, 'themes:manage') }, async (req, reply) => {
    const { expectedVersion } = z.object({ expectedVersion: z.number().int().nonnegative().optional() }).strict().parse(req.body ?? {});
    const publishing = await sql<{ enabled: string }>`select value #>> '{}' as enabled from platform_settings where setting_key = 'themes.publishingEnabled'`.execute(db);
    if (publishing.rows[0]?.enabled === 'false') throw Object.assign(new Error('theme_publishing_disabled'), { statusCode: 403 });
    const tenant = req.tenant!;
    const publishedVersion = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('storefronts').select('store_id').where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirstOrThrow();
      const editorConfig = await sql<{ theme_id: string; draft_config: unknown; version: string }>`select c.theme_id::text, c.draft_config, c.version::text from store_theme_editor_configs c join themes t on t.id=c.theme_id join storefronts f on f.store_id=c.store_id
        where c.store_id=${tenant.storeId}::uuid and (t.slug=case coalesce(f.draft #>> '{design,theme}','origin') when 'default' then 'origin' else coalesce(f.draft #>> '{design,theme}','origin') end
          or (t.slug='origin' and not exists (select 1 from themes active where active.slug=coalesce(f.draft #>> '{design,theme}','origin'))))
        order by (t.slug=coalesce(f.draft #>> '{design,theme}','origin')) desc limit 1 for update of c`.execute(trx);
      const editorDraft = editorConfig.rows[0];
      if (expectedVersion !== undefined && expectedVersion !== Number(editorDraft?.version ?? 0)) return null;
      await sql`update storefronts set published = draft, published_at = now() where store_id = ${tenant.storeId}::uuid`.execute(trx);
      if (editorDraft) {
        const nextVersion = Number(editorDraft.version) + 1;
        await trx.updateTable('store_theme_editor_configs').set({ published_config: editorDraft.draft_config, version: nextVersion, published_version: nextVersion, published_at: new Date(), updated_at: new Date() }).where('store_id','=',tenant.storeId).where('theme_id','=',editorDraft.theme_id).execute();
        await trx.insertInto('store_theme_editor_revisions').values({ store_id: tenant.storeId, theme_id: editorDraft.theme_id, revision_number: nextVersion, config: editorDraft.draft_config, revision_type: 'published', description: 'Published theme', created_by: tenant.userId }).execute();
      }
      await sql`update store_theme_code set published_content = draft_content, updated_at = now()
        where store_id = ${tenant.storeId}::uuid`.execute(trx);
      await removeUnusedImages(trx, tenant.storeId);
      await audit(trx, tenant, 'storefront.published', 'storefront', tenant.storeId);
      return editorDraft ? Number(editorDraft.version) + 1 : 0;
    });
    if (publishedVersion === null) return reply.code(409).send({ error: 'theme_revision_conflict' });
    await removeUnusedStorefrontMedia(db, tenant.storeId);
    return { ok: true, version: publishedVersion };
  });
};

export const publicStorefrontRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/domains/:hostname', async (req, reply) => {
    const { hostname } = z.object({ hostname:z.string().trim().toLowerCase().min(3).max(253).regex(/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/) }).parse(req.params);
    const domain = await db.selectFrom('store_domains as d').innerJoin('stores as s','s.id','d.store_id')
      .select(['s.slug','s.id']).where('d.hostname','=',hostname).where('d.status','=','verified').where('s.status','=','active').executeTakeFirst();
    if (!domain || !await canStoreOperate(db,domain.id)) return reply.code(404).send({ error:'domain_not_found' });
    return { slug:domain.slug };
  });

  app.post('/public/stores/:slug/newsletter', { config: { rateLimit: { max: 8, timeWindow: '1 hour' } } }, async (req, reply) => {
    const params = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/) }).safeParse(req.params);
    const body = z.object({ email: z.string().trim().email().max(254) }).safeParse(req.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'invalid_subscription' });
    const store = await sql<{ id: string }>`select s.id from stores s join storefronts f on f.store_id=s.id
      where s.slug=${params.data.slug} and s.status='active' and f.published is not null`.execute(db);
    const found = store.rows[0];
    if (!found || !(await canStoreOperate(db, found.id))) return reply.code(404).send({ error: 'not_found' });
    await sql`insert into customers (store_id, email, accepts_marketing)
      values (${found.id}::uuid, ${body.data.email.toLowerCase()}, true)
      on conflict (store_id, lower(email)) where email is not null
      do update set accepts_marketing=true, updated_at=now()`.execute(db);
    return reply.code(202).send({ ok: true });
  });

  app.get('/public/stores/:slug/products/:handle/assets/:assetId', async (req, reply) => {
    const { slug, handle, assetId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), assetId: z.string().uuid() }).parse(req.params);
    const asset = await sql<{ object_key: string }>`select a.object_key from product_assets a
      join products p on p.id = a.product_id and p.store_id = a.store_id
      join stores s on s.id = a.store_id join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null and p.status = 'active' and p.handle = ${handle}
        and a.id = ${assetId}::uuid and a.status = 'ready'
        and ((a.asset_type = 'video' and p.seo->>'videoAssetId' = a.id::text) or (a.asset_type = 'model' and p.seo->>'modelAssetId' = a.id::text))`.execute(db);
    if (!asset.rows[0]) return reply.code(404).send({ error: 'not_found' });
    const google = getGoogleStorage();
    if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    try {
      const [url] = await google.bucket.file(asset.rows[0].object_key).getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000, version: 'v4' });
      return reply.redirect(url, 307);
    } catch (error) { req.log.error({ err: error, assetId }, 'Product media read link could not be created'); return reply.code(503).send({ error: 'google_storage_signing_failed' }); }
  });
  app.get('/public/stores/:slug/products/:handle/image/:imageId', async (req, reply) => {
    const { slug, handle, imageId } = z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,63}$/),
      handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      imageId: z.string().uuid(),
    }).parse(req.params);
    const result = await sql<{ image_data: Uint8Array | null; object_key: string | null }>`select i.image_data, i.object_key from (
      select image_data, object_key, id, store_id, product_id from product_images where status='ready'
      union all select image_data, object_key, id, store_id, product_id from product_variant_images
    ) i
      join products p on p.id = i.product_id and p.store_id = i.store_id
      join stores s on s.id = p.store_id
      join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null
        and p.status = 'active' and p.handle = ${handle} and i.id = ${imageId}::uuid`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (row.object_key) {
      const google = getGoogleStorage(); if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
      return reply.type('image/webp').header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(row.object_key).createReadStream());
    }
    if (!row.image_data) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/hero-image/:imageId', async (req, reply) => {
    const { slug, imageId } = z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,63}$/), imageId: z.string().uuid(),
    }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',imageId).where('m.usage','=','hero').where('m.status','=','ready').where(sql<boolean>`f.published->>'heroImageId' = m.id::text`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (media && google) return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
    const result = await sql<{ image_data: Uint8Array }>`
      select i.image_data from storefront_hero_images i
      join stores s on s.id = i.store_id
      join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and i.id = ${imageId}::uuid
        and f.published->>'heroImageId' = i.id::text`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/logo-image/:imageId', async (req, reply) => {
    const { slug, imageId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), imageId: z.string().uuid() }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',imageId).where('m.usage','=','logo').where('m.status','=','ready').where(sql<boolean>`f.published->>'logoImageId' = m.id::text`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (media && google) return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
    const result = await sql<{ image_data: Uint8Array }>`
      select i.image_data from storefront_logo_images i
      join stores s on s.id = i.store_id join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and i.id = ${imageId}::uuid
        and f.published->>'logoImageId' = i.id::text`.execute(db);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(Buffer.from(row.image_data));
  });
  app.get('/public/stores/:slug/media/:assetId', async (req, reply) => {
    const { slug, assetId } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), assetId: z.string().uuid() }).parse(req.params);
    const media = await db.selectFrom('storefront_media_assets as m').innerJoin('stores as s','s.id','m.store_id').innerJoin('storefronts as f','f.store_id','s.id')
      .select(['m.object_key','m.content_type','m.size_bytes']).where('s.slug','=',slug).where('s.status','=','active').where('m.id','=',assetId).where('m.usage','in',['section','hero','logo']).where('m.status','=','ready')
      .where(sql<boolean>`f.published is not null and f.published::text like ${`%${assetId}%`}`).executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (!media || !google) return reply.code(404).send({ error: 'not_found' });
    const size = Number(media.size_bytes);
    const range = req.headers.range ? mediaRange(req.headers.range, size) : undefined;
    reply.header('Accept-Ranges', 'bytes');
    if (range === null) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable')
      .header('Content-Length', range ? range.end - range.start + 1 : size)
      .header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream(range));
  });
  app.get('/public/stores/:slug/collections/:handle/image', async (req, reply) => {
    const { slug, handle } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), handle: z.string().max(120) }).parse(req.params);
    const media = await db.selectFrom('collections as c').innerJoin('stores as s','s.id','c.store_id').innerJoin('storefront_media_assets as m',(join) => join.onRef('m.id','=','c.image_asset_id').onRef('m.store_id','=','c.store_id'))
      .select(['m.object_key','m.content_type']).where('s.slug','=',slug).where('s.status','=','active').where('c.handle','=',handle).where('c.status','=','active').where('m.status','=','ready').executeTakeFirst();
    const google = media ? getGoogleStorage() : null;
    if (!media || !google) return reply.code(404).send({ error: 'not_found' });
    return reply.type(media.content_type).header('Cache-Control','public, max-age=31536000, immutable').header('X-Content-Type-Options','nosniff').send(google.bucket.file(media.object_key).createReadStream());
  });
  app.get('/public/stores/:slug', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/) }).parse(req.params);
    const store = await sql<{ id: string; name: string; currency: string; country: string | null; published: unknown }>`
      select s.id, s.name, s.currency, s.country, f.published from stores s join storefronts f on f.store_id = s.id
      where s.slug = ${slug} and s.status = 'active' and f.published is not null`.execute(db);
    const found = store.rows[0];
    if (!found) return reply.code(404).send({ error: 'not_found' });
    if (!(await canStoreOperate(db, found.id))) return reply.code(404).send({ error: 'store_unavailable' });
    const subscription = await db.selectFrom('platform_subscriptions as sub').innerJoin('platform_subscription_plans as plan','plan.id','sub.plan_id')
      .select(['sub.status','sub.current_period_end','plan.slug as plan_slug']).where('sub.store_id','=',found.id).executeTakeFirst();
    const canRemoveBranding = subscription?.status === 'active' && (!subscription.current_period_end || subscription.current_period_end > new Date()) && subscription.plan_slug !== 'free-trial';
    const publishedTheme = enforceSnapShopBranding(publicMediaPaths(found.published, slug), canRemoveBranding);
    const products = await sql<{
      id: string; title: string; handle: string; description: string; seo: Record<string,unknown>; video_asset_id: string | null; model_asset_id: string | null; product_type: 'physical' | 'digital'; vendor: string | null; tags: string[];
      price_cents: string | null; image_id: string | null; image_alt: string | null;
      variants: { id: string; title: string; sku: string | null; price_cents: string; compare_at_price_cents: string | null; options: Record<string, string>; available: number; image_id: string | null; image_alt: string | null }[];
      images: { id: string; alt: string; position: number }[];
    }>`
      select p.id::text as id, p.title, p.handle, p.description, p.seo,
        (select a.id::text from product_assets a where a.product_id=p.id and a.store_id=p.store_id and a.asset_type='video' and a.status='ready' and p.seo->>'videoAssetId'=a.id::text limit 1) as video_asset_id,
        (select a.id::text from product_assets a where a.product_id=p.id and a.store_id=p.store_id and a.asset_type='model' and a.status='ready' and p.seo->>'modelAssetId'=a.id::text limit 1) as model_asset_id,
        p.product_type, p.vendor, p.tags, min(v.price_cents)::text as price_cents,
        i.id::text as image_id, i.alt as image_alt,
        coalesce((select jsonb_agg(jsonb_build_object(
          'id', pv.id::text, 'title', pv.title, 'sku', pv.sku, 'price_cents', pv.price_cents::text,
          'compare_at_price_cents', pv.compare_at_price_cents::text, 'options', pv.options,
          'available', case when p.product_type = 'digital' then 999 else coalesce((select sum(il.available) from inventory_levels il where il.variant_id = pv.id and il.store_id = p.store_id), 0) end,
          'image_id', pvi.id::text, 'image_alt', pvi.alt
        ) order by pv.position, pv.created_at) from product_variants pv left join product_variant_images pvi on pvi.variant_id = pv.id and pvi.store_id = pv.store_id where pv.product_id = p.id and pv.store_id = p.store_id), '[]'::jsonb) as variants,
        coalesce((select jsonb_agg(jsonb_build_object('id', pi.id::text, 'alt', pi.alt, 'position', pi.position) order by pi.position) from product_images pi where pi.product_id = p.id and pi.store_id = p.store_id), '[]'::jsonb) as images
      from products p left join product_variants v on v.product_id = p.id and v.store_id = p.store_id
      left join lateral (select pi.id, pi.alt from product_images pi where pi.product_id = p.id and pi.store_id = p.store_id and pi.position = 0 limit 1) i on true
      where p.store_id = ${found.id}::uuid and p.status = 'active'
      group by p.id, i.id, i.alt order by p.created_at desc limit 100`.execute(db);
    const pages = await db.selectFrom('content_pages').select(['handle', 'published_title as title'])
      .where('store_id', '=', found.id).where('published_at', 'is not', null).orderBy('published_title').execute();
    const navigation = await db.selectFrom('store_navigation_menus').select('items').where('store_id','=',found.id).where('location','=','main').where('is_primary','=',true).executeTakeFirst();
    const collections = await sql<{ id: string; title: string; handle: string; description: string; image_asset_id: string | null; product_handles: string[] }>`select c.id::text, c.title, c.handle, c.description, c.image_asset_id::text as image_asset_id,
      coalesce(jsonb_agg(p.handle order by cp.position) filter (where p.id is not null), '[]'::jsonb) as product_handles
      from collections c left join collection_products cp on cp.collection_id = c.id and cp.store_id = c.store_id
      left join products p on p.id = cp.product_id and p.store_id = cp.store_id and p.status = 'active'
      where c.store_id = ${found.id}::uuid and c.status = 'active'
      group by c.id order by c.title`.execute(db);
    const policies = await db.selectFrom('store_policies').select(['handle', 'published_title as title'])
      .where('store_id', '=', found.id).where('published_at', 'is not', null).where('show_in_footer', '=', true).orderBy('published_title').execute();
    const contact = await db.selectFrom('store_contact_details').select(['email', 'phone', 'address'])
      .where('store_id', '=', found.id).where('show_on_storefront', '=', true).executeTakeFirst();
    const code = await db.selectFrom('store_theme_code').select(['path', 'published_content'])
      .where('store_id', '=', found.id).where('published_content', 'is not', null).execute();
    const customHtml = code.length === 0 ? null : await renderLiquidStorefront(
      Object.fromEntries(code.map((item) => [item.path, item.published_content!])),
      {
        shop: { name: found.name, slug, currency: found.currency.trim() },
        theme: publishedTheme,
        products: products.rows.map((product) => ({
          ...product,
          price: product.price_cents === null ? 'Price unavailable' : `${(Number(product.price_cents) / 100).toFixed(2)} ${found.currency.trim()}`,
        })),
        pages,
        policies,
      },
    );
    return { name: found.name, currency: found.currency, country: found.country, theme: publishedTheme, navigation: navigation?.items ?? [], products: products.rows, collections: collections.rows.map((collection) => ({ ...collection, image_url: collection.image_asset_id ? `/shop/${encodeURIComponent(slug)}/collections/${encodeURIComponent(collection.handle)}/image` : null })), pages, policies, contact: contact ?? null, custom_html: customHtml };
  });
};
>>>>>>> 6dfe095c54ef885f9586e07f5bb93debd3df87cf
