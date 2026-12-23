import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const standardHandles = {
  refund: 'refund-policy',
  privacy: 'privacy-policy',
  terms: 'terms-of-service',
  shipping: 'shipping-policy',
  contact: 'contact-information',
} as const;
const kind = z.enum(['refund', 'privacy', 'terms', 'shipping', 'contact', 'custom']);
const handle = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const policyBody = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().max(20000),
});
const createBody = policyBody.extend({ kind, handle }).superRefine((value, ctx) => {
  if (value.kind === 'custom') {
    if (Object.values(standardHandles).some((reserved) => reserved === value.handle)) {
      ctx.addIssue({ code: 'custom', path: ['handle'], message: 'This URL is reserved for a standard policy.' });
    }
  } else if (value.handle !== standardHandles[value.kind]) {
    ctx.addIssue({ code: 'custom', path: ['handle'], message: 'Invalid URL for this policy.' });
  }
});
const policyParams = z.object({ policyId: z.string().uuid() });

export const policyRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/policies', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const storeId = req.tenant!.storeId;
    const [items, storefront] = await Promise.all([
      db.selectFrom('store_policies').selectAll().where('store_id', '=', storeId).orderBy('created_at').execute(),
      db.selectFrom('storefronts').select('published').where('store_id', '=', storeId).executeTakeFirst(),
    ]);
    return { items, storefrontPublished: storefront !== undefined && storefront.published !== null };
  });

  app.post('/stores/:storeId/policies', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = createBody.parse(req.body);
    const created = await db.transaction().execute(async (trx) => {
      const policy = await trx.insertInto('store_policies').values({ store_id: tenant.storeId, ...body })
        .returning('id').executeTakeFirstOrThrow();
      await audit(trx, tenant, 'policy.created', 'policy', policy.id, { kind: body.kind });
      return policy;
    });
    return reply.code(201).send(created);
  });

  app.put('/stores/:storeId/policies/:policyId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { policyId } = policyParams.parse(req.params);
    const body = policyBody.parse(req.body);
    const updated = await db.transaction().execute(async (trx) => {
      const policy = await trx.updateTable('store_policies').set({ ...body, updated_at: new Date() })
        .where('store_id', '=', tenant.storeId).where('id', '=', policyId).returning('id').executeTakeFirst();
      if (policy) await audit(trx, tenant, 'policy.updated', 'policy', policyId);
      return policy;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { id: policyId };
  });

  app.patch('/stores/:storeId/policies/:policyId/footer-visibility', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { policyId } = policyParams.parse(req.params);
    const { visible } = z.object({ visible: z.boolean() }).parse(req.body);
    const updated = await db.transaction().execute(async (trx) => {
      const policy = await trx.updateTable('store_policies').set({ show_in_footer: visible, updated_at: new Date() })
        .where('store_id', '=', tenant.storeId).where('id', '=', policyId).returning('id').executeTakeFirst();
      if (policy) await audit(trx, tenant, 'policy.footer_visibility_updated', 'policy', policyId, { visible });
      return policy;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { id: policyId, visible };
  });

  app.post('/stores/:storeId/policies/:policyId/:operation', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { policyId, operation } = policyParams.extend({ operation: z.enum(['publish', 'unpublish']) }).parse(req.params);
    const outcome = await db.transaction().execute(async (trx) => {
      const policy = await trx.selectFrom('store_policies').select(['id', 'body'])
        .where('store_id', '=', tenant.storeId).where('id', '=', policyId).forUpdate().executeTakeFirst();
      if (!policy) return 'not_found' as const;
      if (operation === 'publish' && (!policy.body.trim() || policy.body.includes('{{') || policy.body.includes('}}'))) {
        return 'incomplete_policy' as const;
      }
      await trx.updateTable('store_policies')
        .set(operation === 'publish'
          ? (eb) => ({ published_title: eb.ref('title'), published_body: eb.ref('body'), published_at: new Date() })
          : { published_title: null, published_body: null, published_at: null })
        .where('store_id', '=', tenant.storeId).where('id', '=', policyId).execute();
      await audit(trx, tenant, `policy.${operation}ed`, 'policy', policyId);
      return 'ok' as const;
    });
    if (outcome === 'not_found') return reply.code(404).send({ error: outcome });
    if (outcome === 'incomplete_policy') return reply.code(422).send({ error: outcome });
    return { id: policyId };
  });

  app.delete('/stores/:storeId/policies/:policyId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { policyId } = policyParams.parse(req.params);
    const deleted = await db.transaction().execute(async (trx) => {
      const policy = await trx.deleteFrom('store_policies').where('store_id', '=', tenant.storeId)
        .where('id', '=', policyId).returning('id').executeTakeFirst();
      if (policy) await audit(trx, tenant, 'policy.deleted', 'policy', policyId);
      return policy;
    });
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });
};

export const publicPolicyRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/stores/:slug/policies/:handle', async (req, reply) => {
    const params = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/), handle }).parse(req.params);
    const policy = await db.selectFrom('store_policies as p')
      .innerJoin('stores as s', 's.id', 'p.store_id')
      .innerJoin('storefronts as f', 'f.store_id', 's.id')
      .select(['s.name as store_name', 'p.published_title as title', 'p.published_body as body'])
      .where('s.slug', '=', params.slug).where('s.status', '=', 'active')
      .where('f.published', 'is not', null).where('p.handle', '=', params.handle)
      .where('p.published_at', 'is not', null).executeTakeFirst();
    if (!policy) return reply.code(404).send({ error: 'not_found' });
    return policy;
  });
};
