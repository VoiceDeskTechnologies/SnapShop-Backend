import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';

const eventSchema = z.object({
  sessionId: z.string().uuid(),
  type: z.enum(['page_view', 'product_view', 'add_to_cart', 'checkout_started', 'order_placed']),
  properties: z.object({
    path: z.string().max(240).regex(/^\/[a-zA-Z0-9/_-]*$/).optional(),
    referrer: z.string().max(240).optional(),
    title: z.string().max(120).optional(),
    productHandle: z.string().max(120).regex(/^[a-z0-9-]*$/).optional(),
    orderNumber: z.number().int().positive().optional(),
  }).default({}),
});

export const publicAnalyticsRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.post('/public/stores/:slug/analytics/events', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,63}$/) }).parse(req.params);
    const body = eventSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_event' });
    const store = await db.selectFrom('stores as s').innerJoin('storefronts as f', 'f.store_id', 's.id')
      .select('s.id').where('s.slug', '=', slug).where('s.status', '=', 'active').where('f.published', 'is not', null).executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'not_found' });
    await db.insertInto('analytics_events').values({ store_id: store.id, type: body.data.type, session_id: body.data.sessionId, properties: body.data.properties }).execute();
    return reply.code(202).send({ ok: true });
  });
};
