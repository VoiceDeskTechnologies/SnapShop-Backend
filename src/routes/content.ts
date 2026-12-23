import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const pageBody = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().max(20000),
});
const createBody = pageBody.extend({
  handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});
const pageParams = z.object({ pageId: z.string().uuid() });
const publicParams = z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,63}$/),
  handle: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});

export const contentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const permission = requireStore(db, 'themes:manage');
  app.get('/stores/:storeId/pages', { preHandler: permission }, async (req) => {
    const items = await db.selectFrom('content_pages').selectAll()
      .where('store_id', '=', req.tenant!.storeId).orderBy('created_at', 'desc').execute();
    return { items };
  });
  app.post('/stores/:storeId/pages', { preHandler: permission }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = createBody.parse(req.body);
    const page = await db.transaction().execute(async (trx) => {
      const created = await trx.insertInto('content_pages')
        .values({ store_id: tenant.storeId, ...body }).returning('id').executeTakeFirstOrThrow();
      await audit(trx, tenant, 'content_page.created', 'content_page', created.id);
      return created;
    });
    return reply.code(201).send(page);
  });
  app.put('/stores/:storeId/pages/:pageId', { preHandler: permission }, async (req, reply) => {
    const tenant = req.tenant!;
    const { pageId } = pageParams.parse(req.params);
    const body = pageBody.parse(req.body);
    const updated = await db.transaction().execute(async (trx) => {
      const page = await trx.updateTable('content_pages').set({ ...body, updated_at: new Date() })
        .where('store_id', '=', tenant.storeId).where('id', '=', pageId).returning('id').executeTakeFirst();
      if (page) await audit(trx, tenant, 'content_page.updated', 'content_page', pageId);
      return page;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { id: pageId };
  });
  app.post('/stores/:storeId/pages/:pageId/:operation', { preHandler: permission }, async (req, reply) => {
    const tenant = req.tenant!;
    const { pageId, operation } = pageParams.extend({ operation: z.enum(['publish', 'unpublish']) }).parse(req.params);
    const updated = await db.transaction().execute(async (trx) => {
      const page = await trx.updateTable('content_pages')
        .set(operation === 'publish'
          ? (eb) => ({ published_title: eb.ref('title'), published_body: eb.ref('body'), published_at: new Date() })
          : { published_title: null, published_body: null, published_at: null })
        .where('store_id', '=', tenant.storeId).where('id', '=', pageId).returning('id').executeTakeFirst();
      if (page) await audit(trx, tenant, `content_page.${operation}ed`, 'content_page', pageId);
      return page;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { id: pageId };
  });
  app.delete('/stores/:storeId/pages/:pageId', { preHandler: permission }, async (req, reply) => {
    const tenant = req.tenant!;
    const { pageId } = pageParams.parse(req.params);
    const deleted = await db.transaction().execute(async (trx) => {
      const page = await trx.deleteFrom('content_pages').where('store_id', '=', tenant.storeId)
        .where('id', '=', pageId).returning('id').executeTakeFirst();
      if (page) await audit(trx, tenant, 'content_page.deleted', 'content_page', pageId);
      return page;
    });
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });
};

export const publicContentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/stores/:slug/pages/:handle', async (req, reply) => {
    const { slug, handle } = publicParams.parse(req.params);
    const page = await db.selectFrom('content_pages as p')
      .innerJoin('stores as s', 's.id', 'p.store_id')
      .innerJoin('storefronts as f', 'f.store_id', 's.id')
      .select(['s.name as store_name', 'p.published_title as title', 'p.published_body as body', 'f.published as published_storefront'])
      .where('s.slug', '=', slug).where('s.status', '=', 'active')
      .where('f.published', 'is not', null).where('p.handle', '=', handle)
      .where('p.published_at', 'is not', null).executeTakeFirst();
    if (!page) return reply.code(404).send({ error: 'not_found' });
    const publishedStorefront = page.published_storefront as { pageSections?: Record<string, unknown> } | null;
    return { store_name: page.store_name, title: page.title, body: page.body, sections: publishedStorefront?.pageSections?.[handle] ?? null };
  });
};
