import { buffer } from 'node:stream/consumers';
import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { imageUploadSchema, InvalidImageError, MAX_IMAGE_BASE64, processImage } from '../image-upload.js';
import { audit, requireStore } from '../tenant.js';
import { publishedProductReviews } from '../product-reviews.js';
import { CreditGateError, refundCredits, reserveCredits, settleCredits } from '../ai/credits.js';
import { getAIUnavailableReason, readAIConfig } from '../ai/config.js';
import { AIConfigurationError, createAIProvider } from '../ai/provider-factory.js';
import { AIProviderError } from '../ai/gemini-interactions.js';
import { getStoredObject, getSupabaseStorage, newStorageObjectKey } from '../object-storage.js';

const productBody = z.object({
  title: z.string().trim().min(1).max(255),
  handle: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(120)
    .optional(),
  description: z.string().max(20000).default(''),
  status: z.enum(['draft', 'active', 'archived']).default('draft'),
  productType: z.enum(['physical', 'digital']).default('physical'),
  vendor: z.string().max(120).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).default([]),
  seo: z.object({ title: z.string().max(70).default(''), description: z.string().max(320).default(''), videoUrl: z.union([z.literal(''), z.string().url().max(2000).refine((value) => value.startsWith('https://'))]).optional(), modelUrl: z.union([z.literal(''), z.string().url().max(2000).refine((value) => value.startsWith('https://'))]).optional() }).default({ title: '', description: '' }),
  priceCents: z.number().int().min(0),
  compareAtPriceCents: z.number().int().min(0).nullable().optional(),
  costCents: z.number().int().min(0).nullable().optional(),
  sku: z.string().max(100).nullable().optional(),
  barcode: z.string().max(100).nullable().optional(),
  quantity: z.number().int().min(0).default(0),
});

const productPatch = productBody.partial().omit({ quantity: true });
const variantSchema = z.object({ id: z.string().uuid().optional(), title: z.string().trim().min(1).max(255), sku: z.string().max(100).nullable().optional(), barcode: z.string().max(100).nullable().optional(), priceCents: z.number().int().min(0), compareAtPriceCents: z.number().int().min(0).nullable().optional(), costCents: z.number().int().min(0).nullable().optional(), weightGrams: z.number().int().min(0).nullable().optional(), options: z.record(z.string(), z.string().max(100)).default({}), quantity: z.number().int().min(0).default(0), imageAlt: z.string().max(160).optional(), position: z.number().int().min(0).default(0) });

const listQuery = z.object({
  q: z.string().max(100).optional(),
  status: z.enum(['draft', 'active', 'archived']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  includeVariants: z.enum(['true']).optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

const uuid = z.string().uuid();

function handleFrom(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'product';
}

export const productRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/products', { preHandler: requireStore(db, 'products:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const { q, status, limit, offset, includeVariants } = listQuery.parse(req.query);
    let query = db
      .selectFrom('products as p')
      .leftJoin('product_variants as v', 'v.product_id', 'p.id')
      .leftJoin('inventory_levels as i', 'i.variant_id', 'v.id')
      .select([
        'p.id',
        'p.title',
        'p.handle',
        'p.status',
        'p.product_type',
        'p.vendor',
        'p.tags',
        sql<string | null>`(select a.id::text from product_assets a where a.product_id = p.id and a.store_id = p.store_id and a.asset_type = 'model' and a.status = 'ready' and p.seo->>'modelAssetId' = a.id::text limit 1)`.as('model_asset_id'),
        'p.created_at',
        sql<string | null>`(select pi.id::text from product_images pi where pi.product_id = p.id and pi.store_id = p.store_id and pi.position = 0)`.as('image_id'),
        sql<string>`min(v.price_cents)`.as('price_cents'),
        sql<string>`coalesce(sum(i.available), 0)`.as('inventory'),
      ])
      .where('p.store_id', '=', storeId)
      .groupBy('p.id')
      .orderBy('p.created_at', 'desc')
      .limit(limit)
      .offset(offset);
    query = query.$if(Boolean(includeVariants), builder => builder.select(sql<{
      id: string; title: string; priceCents: number; available: number; options: Record<string, string>;
    }[]>`coalesce((
      select jsonb_agg(jsonb_build_object('id', variant.id, 'title', variant.title,
        'priceCents', variant.price_cents, 'available', case when p.product_type = 'digital' then 999 else coalesce(level.available, 0) end,
        'options', variant.options) order by variant.position)
      from product_variants variant
      left join inventory_levels level on level.variant_id = variant.id and level.store_id = variant.store_id
        and level.location_id = (select id from locations where store_id = p.store_id and is_default = true limit 1)
      where variant.product_id = p.id and variant.store_id = p.store_id
    ), '[]'::jsonb)`.as('variants')));
    if (status) query = query.where('p.status', '=', status);
    if (q) query = query.where('p.title', 'ilike', `%${q.replace(/[%_\\]/g, '\\$&')}%`);
    const rows = await query.execute();
    return {
      items: rows.map((r) => ({ ...r, price_cents: r.price_cents === null ? null : Number(r.price_cents), inventory: Number(r.inventory) })),
      limit,
      offset,
    };
  });

  app.post('/stores/:storeId/products', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = productBody.parse(req.body);
    const handle = body.handle ?? handleFrom(body.title);
    const id = await db.transaction().execute(async (trx) => {
      const product = await trx
        .insertInto('products')
        .values({
          store_id: tenant.storeId,
          title: body.title,
          handle,
          description: body.description,
          status: body.status,
          product_type: body.productType,
          vendor: body.vendor ?? null,
          tags: body.tags,
          seo: body.seo,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const variant = await trx
        .insertInto('product_variants')
        .values({
          store_id: tenant.storeId,
          product_id: product.id,
          sku: body.sku ?? null,
          barcode: body.barcode ?? null,
          price_cents: body.priceCents,
          compare_at_price_cents: body.compareAtPriceCents ?? null,
          cost_cents: body.costCents ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (body.productType === 'physical') {
        const location = await trx
          .selectFrom('locations')
          .select('id')
          .where('store_id', '=', tenant.storeId)
          .where('is_default', '=', true)
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('inventory_levels')
          .values({ store_id: tenant.storeId, variant_id: variant.id, location_id: location.id, available: body.quantity })
          .execute();
      }
      return product.id;
    });
    await audit(db, tenant, 'product.created', 'product', id, { title: body.title });
    return reply.code(201).send({ id, handle });
  });

  app.get('/stores/:storeId/products/:productId', { preHandler: requireStore(db, 'products:read') }, async (req, reply) => {
    const { storeId } = req.tenant!;
    const productId = (req.params as { productId: string }).productId;
    if (!uuid.safeParse(productId).success) return reply.code(404).send({ error: 'not_found' });
    const product = await db.selectFrom('products').selectAll().where('store_id', '=', storeId).where('id', '=', productId).executeTakeFirst();
    if (!product) return reply.code(404).send({ error: 'not_found' });
    const [variants, images, assets] = await Promise.all([
      sql<Record<string, unknown>>`select v.*, coalesce(i.available, 0) as quantity, vi.id as image_id, vi.alt as image_alt from product_variants v left join inventory_levels i on i.variant_id = v.id and i.location_id = (select id from locations where store_id = v.store_id and is_default = true limit 1) left join product_variant_images vi on vi.variant_id = v.id where v.store_id = ${storeId}::uuid and v.product_id = ${productId}::uuid order by v.position`.execute(db),
      sql<{ id: string; position: number; alt: string }>`select id::text, position, alt from product_images where store_id = ${storeId}::uuid and product_id = ${productId}::uuid order by position`.execute(db),
      db.selectFrom('product_assets').select(['id','asset_type','file_name','content_type','size_bytes','status','created_at','object_key']).where('store_id', '=', storeId).where('product_id', '=', productId).where('status', '=', 'ready').orderBy('created_at', 'desc').execute(),
    ]);
    const assetRows = await Promise.all(assets.map(async ({ object_key, ...asset }) => {
      const row = { ...asset, size_bytes: Number(asset.size_bytes), preview_url: null as string | null };
      try { row.preview_url = await getStoredObject(object_key)?.signDownload(3600) ?? null; }
      catch (error) { req.log.warn({ err: error, assetId: asset.id }, 'Could not create product asset preview link'); }
      return row;
    }));
    return { product, variants: variants.rows, images: images.rows, assets: assetRows, reviews: await publishedProductReviews(db, storeId, product.id) };
  });

  app.post('/stores/:storeId/products/:productId/assets/upload-url', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { productId } = z.object({ productId: uuid }).parse(req.params);
    const body = z.object({ assetType: z.enum(['image','video','model']), fileName: z.string().trim().min(1).max(180), contentType: z.string().trim().max(120), sizeBytes: z.number().int().positive(), position: z.number().int().min(0).max(6).optional(), variantId: z.string().uuid().optional(), alt: z.string().trim().max(160).optional().default('') }).parse(req.body);
    const storage = getSupabaseStorage();
    if (!storage) return reply.code(503).send({ error: 'storage_not_configured' });
    const product = await db.selectFrom('products').select(['id','store_id']).where('id', '=', productId).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!product) return reply.code(404).send({ error: 'not_found' });
    const ext = body.fileName.split('.').pop()?.toLowerCase() ?? '';
    const valid = body.assetType === 'image'
      ? ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' } as Record<string,string>)[ext] === body.contentType && body.sizeBytes <= 3 * 1024 * 1024 && (body.position !== undefined) !== Boolean(body.variantId)
      : body.assetType === 'video'
        ? ({ mp4: 'video/mp4', webm: 'video/webm' } as Record<string,string>)[ext] === body.contentType && body.sizeBytes <= 500 * 1024 * 1024
        : ext === 'glb' && body.contentType === 'model/gltf-binary' && body.sizeBytes <= 100 * 1024 * 1024;
    if (!valid) return reply.code(400).send({ error: body.assetType === 'image' ? 'unsupported_image_file' : body.assetType === 'video' ? 'unsupported_video_file' : 'unsupported_model_file' });
    if (body.variantId && !await db.selectFrom('product_variants').select('id').where('id','=',body.variantId).where('product_id','=',productId).where('store_id','=',tenant.storeId).executeTakeFirst()) return reply.code(404).send({ error: 'not_found' });
    const id = randomUUID();
    const safeName = body.fileName.replace(/[^a-zA-Z0-9._()-]+/g, '_').slice(0, 180);
    const objectKey = newStorageObjectKey(`stores/${tenant.storeId}/products/${productId}/${body.assetType === 'image' ? 'images' : body.assetType}/${id}.${ext}`);
    await db.insertInto('product_assets').values({ id, store_id: tenant.storeId, product_id: productId, asset_type: body.assetType, object_key: objectKey, file_name: safeName, content_type: body.contentType, size_bytes: body.sizeBytes, status: 'uploading', position: body.assetType === 'image' ? body.position ?? null : null, alt: body.alt, variant_id: body.assetType === 'image' ? body.variantId ?? null : null }).execute();
    try {
      const uploadUrl = await storage.signUpload(objectKey);
      return reply.code(201).send({ assetId: id, uploadUrl, contentType: body.contentType });
    } catch (error) {
      await db.deleteFrom('product_assets').where('id', '=', id).where('store_id', '=', tenant.storeId).execute();
      req.log.error({ err: error }, 'Object storage could not sign the product upload');
      return reply.code(503).send({ error: 'storage_signing_failed' });
    }
  });

  app.post('/stores/:storeId/products/:productId/assets/:assetId/complete', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { productId, assetId } = z.object({ productId: uuid, assetId: uuid }).parse(req.params);
    const asset = await db.selectFrom('product_assets').selectAll().where('id', '=', assetId).where('store_id', '=', tenant.storeId).where('product_id', '=', productId).executeTakeFirst();
    if (!asset) return reply.code(404).send({ error: 'not_found' });
    const file = getStoredObject(asset.object_key);
    if (!file) return reply.code(503).send({ error: 'storage_not_configured' });
    try {
      const metadata = await file.metadata();
      if (Number(metadata.size) !== Number(asset.size_bytes) || metadata.contentType !== asset.content_type) return reply.code(400).send({ error: 'uploaded_asset_validation_failed' });
      if (asset.asset_type === 'image') {
        const raw = await buffer(await file.openRead());
        let optimized: Buffer;
        try { optimized = await processImage(raw.toString('base64')); } catch (error) { if (error instanceof InvalidImageError) return reply.code(400).send({ error: 'invalid_image' }); throw error; }
        await file.replace(optimized, { contentType: 'image/webp', cacheControl: '31536000' });
        if (asset.variant_id) {
          const old = await db.selectFrom('product_variant_images').select('object_key').where('store_id','=',tenant.storeId).where('variant_id','=',asset.variant_id).executeTakeFirst();
          const saved = await sql<{ id: string }>`insert into product_variant_images (id, store_id, product_id, variant_id, image_data, alt, object_key, content_type, size_bytes) values (${asset.id}::uuid, ${tenant.storeId}::uuid, ${productId}::uuid, ${asset.variant_id}::uuid, null, ${asset.alt}, ${asset.object_key}, 'image/webp', ${optimized.length}) on conflict (variant_id) do update set id=excluded.id, image_data=null, alt=excluded.alt, object_key=excluded.object_key, content_type='image/webp', size_bytes=excluded.size_bytes returning id`.execute(db);
          await db.deleteFrom('product_assets').where('id','=',assetId).where('store_id','=',tenant.storeId).execute();
          if (old?.object_key && old.object_key !== asset.object_key) await getStoredObject(old.object_key)?.remove().catch(() => {});
          const savedImage = saved.rows[0]; if (!savedImage) return reply.code(500).send({ error: 'image_save_failed' });
          return { ok: true, image: { id: savedImage.id, variantId: asset.variant_id, alt: asset.alt } };
        }
        if (asset.position === null) return reply.code(400).send({ error: 'invalid_image_position' });
        const old = await db.selectFrom('product_images').select(['id','object_key']).where('store_id','=',tenant.storeId).where('product_id','=',productId).where('position','=',asset.position).executeTakeFirst();
        const saved = await db.transaction().execute(async (trx) => {
          const row = (await sql<{ id: string; position: number; alt: string }>`insert into product_images (id, store_id, product_id, image_data, original_image_data, original_size_bytes, optimized_size_bytes, optimized_at, alt, position, object_key, content_type, size_bytes, status) values (${asset.id}::uuid, ${tenant.storeId}::uuid, ${productId}::uuid, null, null, ${Number(asset.size_bytes)}, ${optimized.length}, now(), ${asset.alt}, ${asset.position}, ${asset.object_key}, 'image/webp', ${optimized.length}, 'ready') on conflict (product_id,position) do update set id=excluded.id, image_data=null, original_image_data=null, original_size_bytes=excluded.original_size_bytes, optimized_size_bytes=excluded.optimized_size_bytes, optimized_at=now(), alt=excluded.alt, object_key=excluded.object_key, content_type=excluded.content_type, size_bytes=excluded.size_bytes, status='ready' returning id::text, position, alt`.execute(trx)).rows[0];
          await trx.deleteFrom('product_assets').where('id','=',assetId).where('store_id','=',tenant.storeId).execute();
          if (row) await audit(trx, tenant, 'product.image_saved', 'product', productId, { imageId: row.id, position: row.position });
          return row;
        });
        if (old?.object_key && old.object_key !== asset.object_key) await getStoredObject(old.object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, objectKey: old.object_key }, 'Could not remove the replaced product image'));
        if (!saved) return reply.code(404).send({ error: 'not_found' });
        return { ok: true, image: { id: saved.id, position: saved.position, alt: saved.alt } };
      }
      const field = asset.asset_type === 'video' ? 'videoAssetId' : 'modelAssetId';
      const old = await db.selectFrom('product_assets').select('object_key').where('store_id', '=', tenant.storeId).where('product_id', '=', productId).where('asset_type', '=', asset.asset_type).where('status', '=', 'ready').where('id', '!=', assetId).execute();
      await db.transaction().execute(async (trx) => {
        await trx.updateTable('product_assets').set({ status: 'ready' }).where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
        await sql`update products set seo = coalesce(seo, '{}'::jsonb) || jsonb_build_object(${field}, ${assetId}) where id = ${productId}::uuid and store_id = ${tenant.storeId}::uuid`.execute(trx);
        await trx.deleteFrom('product_assets').where('store_id', '=', tenant.storeId).where('product_id', '=', productId).where('asset_type', '=', asset.asset_type).where('status', '=', 'ready').where('id', '!=', assetId).execute();
        await audit(trx, tenant, 'product.asset_uploaded', 'product', productId, { assetId, assetType: asset.asset_type, sizeBytes: Number(asset.size_bytes) });
      });
      await Promise.all(old.map(({ object_key }) => getStoredObject(object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, objectKey: object_key }, 'Unable to remove replaced product asset'))));
      return { ok: true, asset: { id: asset.id, asset_type: asset.asset_type, file_name: asset.file_name, content_type: asset.content_type, size_bytes: Number(asset.size_bytes) } };
    } catch (error) { req.log.error({ err: error, assetId }, 'Uploaded product asset could not be verified in object storage'); return reply.code(502).send({ error: 'uploaded_asset_verification_failed' }); }
  });

  app.delete('/stores/:storeId/products/:productId/assets/:assetId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { productId, assetId } = z.object({ productId: uuid, assetId: uuid }).parse(req.params);
    const asset = await db.selectFrom('product_assets').selectAll().where('id', '=', assetId).where('store_id', '=', tenant.storeId).where('product_id', '=', productId).executeTakeFirst();
    if (!asset) return reply.code(404).send({ error: 'not_found' });
    if (asset.asset_type === 'image') {
      await db.deleteFrom('product_assets').where('id','=',assetId).where('store_id','=',tenant.storeId).execute();
      await getStoredObject(asset.object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, assetId }, 'Could not remove incomplete product image upload'));
      return { ok: true };
    }
    const field = asset.asset_type === 'video' ? 'videoAssetId' : 'modelAssetId';
    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom('product_assets').where('id', '=', assetId).where('store_id', '=', tenant.storeId).execute();
      await sql`update products set seo = coalesce(seo, '{}'::jsonb) - ${field} where id = ${productId}::uuid and store_id = ${tenant.storeId}::uuid and seo->>${field} = ${assetId}`.execute(trx);
      await audit(trx, tenant, 'product.asset_removed', 'product', productId, { assetId, assetType: asset.asset_type });
    });
    await getStoredObject(asset.object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, assetId }, 'Unable to remove product asset from object storage'));
    return { ok: true };
  });

  app.put('/stores/:storeId/products/:productId/images/order', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const params = z.object({ productId: uuid }).safeParse(req.params);
    const body = z.object({ slots: z.array(uuid.nullable()).length(7) }).safeParse(req.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'invalid_image_order' });
    const imageIds = body.data.slots.filter((id): id is string => id !== null);
    if (new Set(imageIds).size !== imageIds.length) return reply.code(400).send({ error: 'invalid_image_order' });
    const result = await db.transaction().execute(async (trx) => {
      const owned = await sql<{ id: string }>`select id::text from product_images where store_id = ${tenant.storeId}::uuid and product_id = ${params.data.productId}::uuid order by position for update`.execute(trx);
      if (owned.rows.length !== imageIds.length || imageIds.some((id) => !owned.rows.some((row) => row.id === id))) return false;
      await sql`update product_images set position = position + 100 where store_id = ${tenant.storeId}::uuid and product_id = ${params.data.productId}::uuid`.execute(trx);
      for (const [position, id] of body.data.slots.entries()) if (id !== null) await sql`update product_images set position = ${position} where id = ${id}::uuid and product_id = ${params.data.productId}::uuid and store_id = ${tenant.storeId}::uuid`.execute(trx);
      return true;
    });
    if (!result) return reply.code(400).send({ error: 'invalid_image_order' });
    await audit(db, tenant, 'product.images_reordered', 'product', params.data.productId, { count: imageIds.length });
    return { ok: true };
  });

  app.delete('/stores/:storeId/products/:productId/images/:imageId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const params = z.object({ productId: uuid, imageId: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const removed = await sql<{ id: string; position: number; object_key: string | null }>`delete from product_images where store_id = ${tenant.storeId}::uuid and product_id = ${params.data.productId}::uuid and id = ${params.data.imageId}::uuid returning id::text, position, object_key`.execute(db);
    if (!removed.rows[0]) return reply.code(404).send({ error: 'not_found' });
    if (removed.rows[0].object_key) await getStoredObject(removed.rows[0].object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, imageId: params.data.imageId }, 'Could not remove product image from object storage'));
    return { ok: true };
  });

  app.get('/stores/:storeId/products/:productId/images/:imageId', { preHandler: requireStore(db, 'products:read') }, async (req, reply) => {
    const tenant = req.tenant!; const params = z.object({ productId: uuid, imageId: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const result = await sql<{ image_data: Uint8Array | null; object_key: string | null }>`select image_data, object_key from product_images where store_id = ${tenant.storeId}::uuid and product_id = ${params.data.productId}::uuid and id = ${params.data.imageId}::uuid and status='ready'`.execute(db);
    if (!result.rows[0]) return reply.code(404).send({ error: 'not_found' });
    if (result.rows[0].object_key) {
      const file = getStoredObject(result.rows[0].object_key); if (!file) return reply.code(503).send({ error: 'storage_not_configured' });
      const body = await file.openRead();
      return reply.type('image/webp').header('Cache-Control', 'private, max-age=300').header('X-Content-Type-Options', 'nosniff').send(body);
    }
    if (!result.rows[0].image_data) return reply.code(404).send({ error: 'not_found' });
    return reply.type('image/webp').header('Cache-Control', 'private, max-age=300').header('X-Content-Type-Options', 'nosniff').send(Buffer.from(result.rows[0].image_data));
  });

  app.put('/stores/:storeId/products/:productId/variants', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const productId = z.string().uuid().safeParse((req.params as { productId: string }).productId);
    const parsed = z.object({ variants: z.array(variantSchema).min(1).max(100) }).safeParse(req.body);
    if (!productId.success || !parsed.success) return reply.code(400).send({ error: 'invalid_variants' });
    const result = await db.transaction().execute(async (trx) => {
      const product = await trx.selectFrom('products').select(['id', 'product_type']).where('id', '=', productId.data).where('store_id', '=', tenant.storeId).executeTakeFirst();
      if (!product) return null;
      const existing = await trx.selectFrom('product_variants').select('id').where('store_id', '=', tenant.storeId).where('product_id', '=', productId.data).execute();
      const keep = new Set<string>();
      const location = product.product_type === 'physical' ? await trx.selectFrom('locations').select('id').where('store_id', '=', tenant.storeId).where('is_default', '=', true).executeTakeFirst() : null;
      for (const [index, item] of parsed.data.variants.entries()) {
        const values = { title: item.title, sku: item.sku ?? null, barcode: item.barcode ?? null, price_cents: item.priceCents, compare_at_price_cents: item.compareAtPriceCents ?? null, cost_cents: item.costCents ?? null, weight_grams: item.weightGrams ?? null, options: item.options, position: item.position ?? index };
        let id = item.id;
        if (id && existing.some((row) => row.id === id)) {
          await trx.updateTable('product_variants').set(values).where('id', '=', id).where('product_id', '=', productId.data).where('store_id', '=', tenant.storeId).execute();
        } else {
          const row = await trx.insertInto('product_variants').values({ ...values, store_id: tenant.storeId, product_id: productId.data }).returning('id').executeTakeFirstOrThrow(); id = row.id;
        }
        keep.add(id!);
        if (location) await trx.insertInto('inventory_levels').values({ store_id: tenant.storeId, variant_id: id!, location_id: location.id, available: item.quantity }).onConflict((oc) => oc.columns(['variant_id', 'location_id']).doUpdateSet({ available: item.quantity, updated_at: new Date() })).execute();
        if (item.imageAlt !== undefined) await trx.updateTable('product_variant_images').set({ alt: item.imageAlt }).where('store_id', '=', tenant.storeId).where('product_id', '=', productId.data).where('variant_id', '=', id!).execute();
      }
      for (const row of existing) if (!keep.has(row.id)) await trx.deleteFrom('product_variants').where('id', '=', row.id).where('store_id', '=', tenant.storeId).execute();
      return { count: keep.size };
    });
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'product.variants_updated', 'product', productId.data, result);
    return result;
  });

  app.post('/stores/:storeId/products/:productId/variants/:variantId/image', { preHandler: requireStore(db, 'products:write'), bodyLimit: MAX_IMAGE_BASE64 + 2048 }, async (req, reply) => {
    const tenant = req.tenant!; const params = z.object({ productId: uuid, variantId: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const body = imageUploadSchema.parse(req.body); let image: Buffer;
    try { image = await processImage(body.data); } catch (error) { if (error instanceof InvalidImageError) return reply.code(400).send({ error: 'invalid_image' }); throw error; }
    const saved = await sql<{ id: string }>`insert into product_variant_images (store_id, product_id, variant_id, image_data, alt) select v.store_id, v.product_id, v.id, ${image}, ${body.alt} from product_variants v where v.id = ${params.data.variantId}::uuid and v.product_id = ${params.data.productId}::uuid and v.store_id = ${tenant.storeId}::uuid on conflict (variant_id) do update set image_data = excluded.image_data, alt = excluded.alt returning id`.execute(db);
    if (!saved.rows[0]) return reply.code(404).send({ error: 'not_found' });
    return { id: saved.rows[0].id };
  });

  app.get('/stores/:storeId/ai/product-description/credits', { preHandler: requireStore(db, 'products:write') }, async (req) => {
    const tenant = req.tenant!; const [cost, balance, subscription] = await Promise.all([
      db.selectFrom('ai_operation_costs').select(['credits', 'enabled']).where('operation', '=', 'product_description').executeTakeFirst(),
      db.selectFrom('ai_credit_balances').select(['available']).where('store_id', '=', tenant.storeId).executeTakeFirst(),
      db.selectFrom('platform_subscriptions as s').innerJoin('platform_plan_entitlements as e', 'e.plan_id', 's.plan_id').select(['s.current_period_end', 's.status', 'e.monthly_ai_credits']).where('s.store_id', '=', tenant.storeId).where('s.status', 'in', ['active', 'trialing']).executeTakeFirst(),
    ]);
    const reason = getAIUnavailableReason(readAIConfig()) ?? (!subscription || !subscription.current_period_end || subscription.current_period_end <= new Date() ? 'plan_not_active' : subscription.monthly_ai_credits === null ? 'credits_not_configured' : !cost?.enabled ? 'operation_not_configured' : null);
    return { available: reason === null, reason, credits: cost?.credits ?? null, availableCredits: balance?.available ?? (subscription?.monthly_ai_credits ?? null) };
  });

  app.post('/stores/:storeId/ai/product-description', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const body = z.object({ product: z.string().trim().min(2).max(500), details: z.string().trim().max(5000).default(''), length: z.enum(['short', 'medium', 'long']), tone: z.enum(['professional', 'fun', 'creative', 'friendly', 'luxurious', 'persuasive']) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const config = readAIConfig(); let provider;
    try { provider = createAIProvider(); } catch (error) { if (error instanceof AIConfigurationError) return reply.code(503).send({ error: 'ai_not_configured', reason: error.reason }); throw error; }
    const requestKey = crypto.randomUUID(); let reservation: { ledgerId: string; credits: number };
    try { reservation = await reserveCredits(db, { storeId: tenant.storeId, actorId: tenant.userId, conversationId: null, operation: 'product_description', requestKey }); }
    catch (error) { if (error instanceof CreditGateError) return reply.code(403).send({ error: error.code }); throw error; }
    try {
      const wordRange = { short: '40–70', medium: '100–160', long: '220–320' }[body.data.length];
      const result = await provider.generateText({ systemInstruction: 'Write accurate, customer-facing ecommerce product descriptions. Only use facts supplied by the merchant; never invent materials, certifications, benefits, warranties, or specifications. Return only the description text.', messages: [{ role: 'user', content: `Product: ${body.data.product}\nMerchant details: ${body.data.details || 'None provided'}\nLength: ${body.data.length}, about ${wordRange} words.\nTone: ${body.data.tone}.` }], maxOutputTokens: config.AI_MAX_OUTPUT_TOKENS, temperature: config.AI_DEFAULT_TEMPERATURE });
      await settleCredits(db, { ledgerId: reservation.ledgerId, storeId: tenant.storeId, provider: result.provider, model: result.model, usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } });
      return { description: result.text.trim(), creditsUsed: reservation.credits };
    } catch (error) { await refundCredits(db, { ledgerId: reservation.ledgerId, storeId: tenant.storeId }); if (error instanceof AIProviderError) return reply.code(502).send({ error: 'ai_provider_error' }); throw error; }
  });

  app.post('/stores/:storeId/products/:productId/image', {
    preHandler: requireStore(db, 'products:write'), bodyLimit: MAX_IMAGE_BASE64 + 2048,
  }, async (req, reply) => {
    const tenant = req.tenant!;
    const { productId } = req.params as { productId: string };
    if (!uuid.safeParse(productId).success) return reply.code(404).send({ error: 'not_found' });
    const exists = await db.selectFrom('products').select('id').where('id', '=', productId).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!exists) return reply.code(404).send({ error: 'not_found' });
    const body = imageUploadSchema.parse(req.body);
    const { position } = z.object({ position: z.coerce.number().int().min(0).max(6).default(0) }).parse(req.query);
    const slotExists = await sql<{ id: string }>`select id::text from product_images where store_id = ${tenant.storeId}::uuid and product_id = ${productId}::uuid and position = ${position}`.execute(db);
    if (!slotExists.rows[0]) {
      const count = await sql<{ count: number }>`select count(*)::int as count from product_images where store_id = ${tenant.storeId}::uuid and product_id = ${productId}::uuid`.execute(db);
      if (count.rows[0]!.count >= 7) return reply.code(400).send({ error: 'invalid_image_position' });
    }
    let image: Buffer;
    try {
      image = await processImage(body.data);
    } catch (error) {
      if (!(error instanceof InvalidImageError)) throw error;
      req.log.warn({ err: error }, 'Unable to process product image');
      return reply.code(400).send({ error: 'invalid_image' });
    }
    const id = await db.transaction().execute(async (trx) => {
      const original = Buffer.from(body.data,'base64');
      const result = await sql<{ id: string }>`insert into product_images (store_id, product_id, image_data, original_image_data, original_size_bytes, optimized_size_bytes, alt, position)
        select p.store_id, p.id, ${image}, ${original}, ${original.length}, ${image.length}, ${body.alt}, ${position} from products p
        where p.id = ${productId}::uuid and p.store_id = ${tenant.storeId}::uuid
        on conflict (product_id, position) do update set id = excluded.id, image_data = excluded.image_data, original_image_data = excluded.original_image_data, original_size_bytes = excluded.original_size_bytes, optimized_size_bytes = excluded.optimized_size_bytes, optimized_at = null, alt = excluded.alt
        returning id`.execute(trx);
      if (!result.rows[0]) return null;
      await audit(trx, tenant, 'product.image_saved', 'product', productId, { imageId: result.rows[0].id });
      return result.rows[0].id;
    });
    if (!id) return reply.code(404).send({ error: 'not_found' });
    return { id };
  });

  app.delete('/stores/:storeId/products/:productId/image', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { productId } = req.params as { productId: string };
    if (!uuid.safeParse(productId).success) return reply.code(404).send({ error: 'not_found' });
    const removed = await db.transaction().execute(async (trx) => {
      const result = await sql<{ id: string }>`delete from product_images where product_id = ${productId}::uuid and store_id = ${tenant.storeId}::uuid returning id`.execute(trx);
      if (!result.rows[0]) return false;
      await audit(trx, tenant, 'product.image_removed', 'product', productId);
      return true;
    });
    if (!removed) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  app.patch('/stores/:storeId/products/:productId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const productId = (req.params as { productId: string }).productId;
    if (!uuid.safeParse(productId).success) return reply.code(404).send({ error: 'not_found' });
    const body = productPatch.parse(req.body);
    const updated = await db.transaction().execute(async (trx) => {
      const p = await trx
        .updateTable('products')
        .set({
          ...(body.title !== undefined && { title: body.title }),
          ...(body.handle !== undefined && { handle: body.handle }),
          ...(body.description !== undefined && { description: body.description }),
          ...(body.status !== undefined && { status: body.status }),
          ...(body.productType !== undefined && { product_type: body.productType }),
          ...(body.vendor !== undefined && { vendor: body.vendor }),
          ...(body.tags !== undefined && { tags: body.tags }),
          ...(body.seo !== undefined && { seo: body.seo }),
          updated_at: new Date(),
        })
        .where('store_id', '=', tenant.storeId)
        .where('id', '=', productId)
        .returning('id')
        .executeTakeFirst();
      if (!p) return false;
      const variantChanges = {
        ...(body.priceCents !== undefined && { price_cents: body.priceCents }),
        ...(body.compareAtPriceCents !== undefined && { compare_at_price_cents: body.compareAtPriceCents }),
        ...(body.costCents !== undefined && { cost_cents: body.costCents }),
        ...(body.sku !== undefined && { sku: body.sku }),
        ...(body.barcode !== undefined && { barcode: body.barcode }),
      };
      if (Object.keys(variantChanges).length > 0) {
        await trx
          .updateTable('product_variants')
          .set(variantChanges)
          .where('store_id', '=', tenant.storeId)
          .where('product_id', '=', productId)
          .execute();
      }
      return true;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'product.updated', 'product', productId, { fields: Object.keys(body) });
    return { id: productId };
  });

  app.delete('/stores/:storeId/products/:productId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const productId = (req.params as { productId: string }).productId;
    if (!uuid.safeParse(productId).success) return reply.code(404).send({ error: 'not_found' });
    const assets = await db.selectFrom('product_assets').select('object_key').where('store_id', '=', tenant.storeId).where('product_id', '=', productId).execute();
    const res = await db
      .deleteFrom('products')
      .where('store_id', '=', tenant.storeId)
      .where('id', '=', productId)
      .returning('id')
      .executeTakeFirst();
    if (!res) return reply.code(404).send({ error: 'not_found' });
    await Promise.all(assets.map(({ object_key }) => getStoredObject(object_key)?.remove().catch((error: unknown) => req.log.warn({ err: error, objectKey: object_key }, 'Unable to remove deleted product media from object storage'))));
    await audit(db, tenant, 'product.deleted', 'product', productId);
    return reply.code(204).send();
  });
};
