import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const listQuery = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  marketing: z.enum(['subscribed', 'unsubscribed']).optional(),
});

const customerBody = z.object({
  email: z.string().email().max(254).transform((e) => e.toLowerCase()),
  firstName: z.string().max(100).nullable().optional(),
  lastName: z.string().max(100).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).default([]),
  acceptsMarketing: z.boolean().default(false),
  notes: z.string().max(5000).nullable().optional(),
});

export const customerRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/customers', { preHandler: requireStore(db, 'customers:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const { q, limit, offset, marketing } = listQuery.parse(req.query);
    const orderSummary = db.selectFrom('orders').select('customer_id')
      .select((eb) => [eb.fn.countAll<number>().as('order_count'), eb.fn.coalesce(eb.fn.sum('total_cents'), eb.val(0)).as('total_spent_cents')])
      .where('store_id', '=', storeId).where('customer_id', 'is not', null).where('status', '<>', 'cancelled')
      .where('payment_status', 'in', ['paid', 'partially_refunded']).groupBy('customer_id').as('order_summary');
    let query = db
      .selectFrom('customers')
      .leftJoin(orderSummary, 'order_summary.customer_id', 'customers.id')
      .select(['customers.id', 'email', 'first_name', 'last_name', 'phone', 'tags', 'accepts_marketing', 'customers.created_at', 'order_summary.order_count', 'order_summary.total_spent_cents'])
      .where('store_id', '=', storeId)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);
    let countQuery = db.selectFrom('customers').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id', '=', storeId);
    if (marketing) {
      query = query.where('accepts_marketing', '=', marketing === 'subscribed');
      countQuery = countQuery.where('accepts_marketing', '=', marketing === 'subscribed');
    }
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      query = query.where((eb) => eb.or([eb('email', 'ilike', like), eb('first_name', 'ilike', like), eb('last_name', 'ilike', like)]));
      countQuery = countQuery.where((eb) => eb.or([eb('email', 'ilike', like), eb('first_name', 'ilike', like), eb('last_name', 'ilike', like)]));
    }
    const [items, total, customers, subscribed] = await Promise.all([
      query.execute(), countQuery.executeTakeFirstOrThrow(),
      db.selectFrom('customers').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id', '=', storeId).executeTakeFirstOrThrow(),
      db.selectFrom('customers').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id', '=', storeId).where('accepts_marketing', '=', true).executeTakeFirstOrThrow(),
    ]);
    return { items: items.map((row) => ({ ...row, order_count: Number(row.order_count ?? 0), total_spent_cents: Number(row.total_spent_cents ?? 0) })), total: Number(total.count), totals: { customers: Number(customers.count), subscribed: Number(subscribed.count) }, limit, offset };
  });

  app.post('/stores/:storeId/customers', { preHandler: requireStore(db, 'customers:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = customerBody.parse(req.body);
    const row = await db
      .insertInto('customers')
      .values({
        store_id: tenant.storeId,
        email: body.email,
        first_name: body.firstName ?? null,
        last_name: body.lastName ?? null,
        phone: body.phone ?? null,
        tags: body.tags,
        accepts_marketing: body.acceptsMarketing,
        notes: body.notes ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(db, tenant, 'customer.created', 'customer', row.id);
    return reply.code(201).send({ id: row.id });
  });

  app.patch('/stores/:storeId/customers/:customerId/marketing-consent', { preHandler: requireStore(db, 'customers:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(req.params);
    const { acceptsMarketing } = z.object({ acceptsMarketing: z.boolean() }).parse(req.body);
    const customer = await db.transaction().execute(async (trx) => {
      const row = await trx.updateTable('customers').set({ accepts_marketing: acceptsMarketing })
        .where('store_id', '=', tenant.storeId).where('id', '=', customerId).returning('id').executeTakeFirst();
      if (row) await audit(trx, tenant, 'customer.marketing_consent_updated', 'customer', customerId, { acceptsMarketing });
      return row;
    });
    if (!customer) return reply.code(404).send({ error: 'not_found' });
    return { id: customerId };
  });
};
