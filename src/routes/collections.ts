import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';
import { getGoogleStorage } from '../google-storage.js';
import { InvalidImageError, processImage } from '../image-upload.js';

const uuid = z.string().uuid();
const bodySchema = z.object({ title: z.string().trim().min(1).max(255), handle: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120), description: z.string().max(20000).default(''), status: z.enum(['draft', 'active']).default('draft'), productIds: z.array(uuid).max(500).default([]) });

export const collectionRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/collections', { preHandler: requireStore(db, 'products:read') }, async (req) => {
    const { storeId } = req.tenant!; const q = z.object({ q: z.string().max(100).optional() }).parse(req.query).q;
    let query = db.selectFrom('collections as c').select(['c.id', 'c.title', 'c.handle', 'c.description', 'c.status', 'c.updated_at'])
      .select((eb) => eb.selectFrom('collection_products as cp').select(eb.fn.countAll<number>().as('count')).whereRef('cp.collection_id', '=', 'c.id').as('product_count'))
      .where('c.store_id', '=', storeId).orderBy('c.updated_at', 'desc');
    if (q) query = query.where('c.title', 'ilike', `%${q.replace(/[%_\\]/g, '\\$&')}%`);
    const items = await query.execute();
    return { items: items.map((item) => ({ ...item, product_count: Number(item.product_count) })) };
  });

  app.get('/stores/:storeId/collections/:collectionId', { preHandler: requireStore(db, 'products:read') }, async (req, reply) => {
    const tenant = req.tenant!; const id = uuid.safeParse((req.params as { collectionId: string }).collectionId);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const collection = await db.selectFrom('collections').selectAll().where('store_id', '=', tenant.storeId).where('id', '=', id.data).executeTakeFirst();
    if (!collection) return reply.code(404).send({ error: 'not_found' });
    const products = await sql<{ id: string; title: string; handle: string; status: string; position: number }>`select p.id::text, p.title, p.handle, p.status, cp.position from collection_products cp join products p on p.id = cp.product_id and p.store_id = cp.store_id where cp.store_id = ${tenant.storeId}::uuid and cp.collection_id = ${id.data}::uuid order by cp.position, p.title`.execute(db);
    return { collection, products: products.rows };
  });
  app.get('/stores/:storeId/collections/:collectionId/image/:assetId', { preHandler: requireStore(db, 'products:read') }, async (req, reply) => {
    const tenant = req.tenant!; const { collectionId, assetId } = z.object({ collectionId: uuid, assetId: uuid }).parse(req.params);
    const asset = await db.selectFrom('collections as c').innerJoin('storefront_media_assets as m',(join) => join.onRef('m.id','=','c.image_asset_id').onRef('m.store_id','=','c.store_id'))
      .select(['m.object_key']).where('c.id','=',collectionId).where('c.store_id','=',tenant.storeId).where('m.id','=',assetId).where('m.status','=','ready').executeTakeFirst();
    const google = asset ? getGoogleStorage() : null; if (!asset || !google) return reply.code(asset ? 503 : 404).send({ error: asset ? 'google_storage_not_configured' : 'not_found' });
    const [url] = await google.bucket.file(asset.object_key).getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000, version: 'v4' });
    return { url };
  });

  app.post('/stores/:storeId/collections/:collectionId/image/upload-url', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { collectionId } = z.object({ collectionId: uuid }).parse(req.params);
    const body = z.object({ fileName: z.string().trim().min(1).max(180), contentType: z.enum(['image/png','image/jpeg','image/webp']), sizeBytes: z.number().int().positive(), alt: z.string().trim().max(160).default('') }).parse(req.body);
    if (body.sizeBytes > 3 * 1024 * 1024) return reply.code(400).send({ error: 'unsupported_image_file' });
    const collection = await db.selectFrom('collections').select('id').where('store_id','=',tenant.storeId).where('id','=',collectionId).executeTakeFirst();
    if (!collection) return reply.code(404).send({ error: 'not_found' });
    const google = getGoogleStorage(); if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const id = crypto.randomUUID(); const ext = body.fileName.split('.').pop()?.toLowerCase() ?? '';
    if (!({ png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp' } as Record<string,string>)[ext] || ({ png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp' } as Record<string,string>)[ext] !== body.contentType) return reply.code(400).send({ error: 'unsupported_image_file' });
    const objectKey = `stores/${tenant.storeId}/collections/${collectionId}/${id}.${ext}`;
    await db.insertInto('storefront_media_assets').values({ id, store_id: tenant.storeId, collection_id: collectionId, usage: 'collection', media_type: 'image', object_key: objectKey, file_name: body.fileName.replace(/[^a-zA-Z0-9._()-]+/g,'_').slice(0,180), content_type: body.contentType, size_bytes: body.sizeBytes, alt: body.alt, status: 'uploading' }).execute();
    try {
      const [uploadUrl] = await google.bucket.file(objectKey).getSignedUrl({ action: 'write', contentType: body.contentType, expires: Date.now() + 15 * 60 * 1000, version: 'v4' });
      return reply.code(201).send({ assetId: id, uploadUrl, contentType: body.contentType });
    } catch (error) { await db.deleteFrom('storefront_media_assets').where('id','=',id).where('store_id','=',tenant.storeId).execute(); req.log.error({ err: error, id }, 'Could not sign collection image upload'); return reply.code(503).send({ error: 'google_storage_signing_failed' }); }
  });
  app.post('/stores/:storeId/collections/:collectionId/image/:assetId/complete', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { collectionId, assetId } = z.object({ collectionId: uuid, assetId: uuid }).parse(req.params);
    const asset = await db.selectFrom('storefront_media_assets').selectAll().where('id','=',assetId).where('store_id','=',tenant.storeId).where('collection_id','=',collectionId).where('usage','=','collection').executeTakeFirst();
    const google = getGoogleStorage(); if (!asset || !google) return reply.code(asset ? 503 : 404).send({ error: asset ? 'google_storage_not_configured' : 'not_found' });
    const file = google.bucket.file(asset.object_key);
    try {
      const [metadata] = await file.getMetadata();
      if (Number(metadata.size) !== Number(asset.size_bytes) || metadata.contentType !== asset.content_type) return reply.code(400).send({ error: 'uploaded_asset_validation_failed' });
      const [raw] = await file.download(); let optimized: Buffer;
      try { optimized = await processImage(raw.toString('base64')); } catch (error) { if (error instanceof InvalidImageError) return reply.code(400).send({ error: 'invalid_image' }); throw error; }
      await file.save(optimized, { resumable: false, metadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
      const old = await db.transaction().execute(async (trx) => {
        const collection = await trx.selectFrom('collections').select('image_asset_id').where('id','=',collectionId).where('store_id','=',tenant.storeId).forUpdate().executeTakeFirst();
        if (!collection) return null;
        await trx.updateTable('storefront_media_assets').set({ status: 'ready', content_type: 'image/webp', size_bytes: optimized.length }).where('id','=',assetId).where('store_id','=',tenant.storeId).execute();
        await trx.updateTable('collections').set({ image_asset_id: assetId, updated_at: new Date() }).where('id','=',collectionId).where('store_id','=',tenant.storeId).execute();
        await audit(trx, tenant, 'collection.image_uploaded', 'collection', collectionId, { assetId, fileName: asset.file_name });
        return collection.image_asset_id;
      });
      if (old && old !== assetId) {
        const oldAsset = await db.selectFrom('storefront_media_assets').select('object_key').where('id','=',old).where('store_id','=',tenant.storeId).executeTakeFirst();
        await db.deleteFrom('storefront_media_assets').where('id','=',old).where('store_id','=',tenant.storeId).execute();
        if (oldAsset) await google.bucket.file(oldAsset.object_key).delete({ ignoreNotFound: true }).catch(() => {});
      }
      return { ok: true, asset: { id: assetId, fileName: asset.file_name, alt: asset.alt } };
    } catch (error) { req.log.error({ err: error, assetId }, 'Collection image could not be verified'); return reply.code(502).send({ error: 'uploaded_asset_verification_failed' }); }
  });
  app.delete('/stores/:storeId/collections/:collectionId/image', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { collectionId } = z.object({ collectionId: uuid }).parse(req.params);
    const old = await db.transaction().execute(async (trx) => {
      const collection = await trx.selectFrom('collections').select('image_asset_id').where('id','=',collectionId).where('store_id','=',tenant.storeId).forUpdate().executeTakeFirst();
      if (!collection) return undefined;
      await trx.updateTable('collections').set({ image_asset_id: null, updated_at: new Date() }).where('id','=',collectionId).where('store_id','=',tenant.storeId).execute();
      return collection.image_asset_id;
    });
    if (old === undefined) return reply.code(404).send({ error: 'not_found' });
    if (old) {
      const asset = await db.selectFrom('storefront_media_assets').select('object_key').where('id','=',old).where('store_id','=',tenant.storeId).executeTakeFirst();
      await db.deleteFrom('storefront_media_assets').where('id','=',old).where('store_id','=',tenant.storeId).execute();
      const google = getGoogleStorage(); if (google && asset) await google.bucket.file(asset.object_key).delete({ ignoreNotFound: true }).catch((error: unknown) => req.log.warn({ err: error, assetId: old }, 'Could not delete collection image from Google Cloud Storage'));
      await audit(db, tenant, 'collection.image_removed', 'collection', collectionId, { assetId: old });
    }
    return { ok: true };
  });

  app.post('/stores/:storeId/collections', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const body = bodySchema.parse(req.body);
    const id = await db.transaction().execute(async (trx) => {
      const valid = body.productIds.length ? await trx.selectFrom('products').select('id').where('store_id', '=', tenant.storeId).where('id', 'in', body.productIds).execute() : [];
      if (valid.length !== new Set(body.productIds).size) return null;
      const row = await trx.insertInto('collections').values({ store_id: tenant.storeId, title: body.title, handle: body.handle, description: body.description, status: body.status }).returning('id').executeTakeFirstOrThrow();
      if (body.productIds.length) await trx.insertInto('collection_products').values(body.productIds.map((productId, position) => ({ store_id: tenant.storeId, collection_id: row.id, product_id: productId, position }))).execute();
      return row.id;
    });
    if (!id) return reply.code(400).send({ error: 'invalid_products' });
    await audit(db, tenant, 'collection.created', 'collection', id, { title: body.title });
    return reply.code(201).send({ id });
  });

  app.patch('/stores/:storeId/collections/:collectionId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const id = uuid.safeParse((req.params as { collectionId: string }).collectionId); const body = bodySchema.partial().safeParse(req.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: 'invalid_collection' });
    const updated = await db.transaction().execute(async (trx): Promise<'ok' | 'not_found' | 'invalid_products'> => {
      if (body.data.productIds !== undefined) {
        const valid = body.data.productIds.length ? await trx.selectFrom('products').select('id').where('store_id', '=', tenant.storeId).where('id', 'in', body.data.productIds).execute() : [];
        if (valid.length !== new Set(body.data.productIds).size) return 'invalid_products';
      }
      const collection = await trx.updateTable('collections').set({ ...(body.data.title !== undefined && { title: body.data.title }), ...(body.data.handle !== undefined && { handle: body.data.handle }), ...(body.data.description !== undefined && { description: body.data.description }), ...(body.data.status !== undefined && { status: body.data.status }), updated_at: new Date() }).where('store_id', '=', tenant.storeId).where('id', '=', id.data).returning('id').executeTakeFirst();
      if (!collection) return 'not_found';
      if (body.data.productIds !== undefined) {
        await trx.deleteFrom('collection_products').where('store_id', '=', tenant.storeId).where('collection_id', '=', id.data).execute();
        if (body.data.productIds.length) await trx.insertInto('collection_products').values(body.data.productIds.map((productId, position) => ({ store_id: tenant.storeId, collection_id: id.data, product_id: productId, position }))).execute();
      }
      return 'ok';
    });
    if (updated === 'not_found') return reply.code(404).send({ error: 'not_found' });
    if (updated === 'invalid_products') return reply.code(400).send({ error: 'invalid_products' });
    await audit(db, tenant, 'collection.updated', 'collection', id.data, { fields: Object.keys(body.data) });
    return { id: id.data };
  });

  app.delete('/stores/:storeId/collections/:collectionId', { preHandler: requireStore(db, 'products:write') }, async (req, reply) => {
    const tenant = req.tenant!; const id = uuid.safeParse((req.params as { collectionId: string }).collectionId);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const removed = await db.deleteFrom('collections').where('store_id', '=', tenant.storeId).where('id', '=', id.data).returning('id').executeTakeFirst();
    if (!removed) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'collection.deleted', 'collection', id.data);
    return { ok: true };
  });
};
