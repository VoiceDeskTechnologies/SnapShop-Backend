import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore, type Tenant } from '../tenant.js';
import { decrementInventory } from '../inventory.js';
import { paymentReview } from '../payments/review.js';
import { sendOrderEmail, type OrderEmailKey } from '../order-email.js';

// Earlier dashboard orders only recorded their origin in the audit log.
const methodExpression = sql<string | null>`coalesce(orders.payment_method, case when exists (
  select 1 from audit_logs a where a.store_id = orders.store_id and a.entity_type = 'order'
    and a.entity_id = orders.id::text and a.action = 'order.created_manually'
) then 'Manual' end)`;
const paymentMethod = methodExpression.as('payment_method');

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['open', 'cancelled', 'closed']).optional(),
  paymentStatus: z.enum(['pending', 'authorized', 'paid', 'partially_refunded', 'refunded', 'voided']).optional(),
  fulfilmentStatus: z.enum(['unfulfilled', 'partial', 'fulfilled', 'returned']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

const createOrderBody = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()).nullable().optional(),
  firstName: z.string().trim().max(100).nullable().optional(),
  lastName: z.string().trim().max(100).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  paymentStatus: z.enum(['pending', 'paid']).default('pending'),
  items: z.array(z.object({ variantId: z.string().uuid(), quantity: z.number().int().min(1).max(999) })).min(1).max(50),
});
const fulfillBody = z.object({
  items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.number().int().min(1).max(999) })).min(1).max(50),
  trackingCompany: z.string().trim().max(100).optional().default(''),
  trackingNumber: z.string().trim().max(120).optional().default(''),
  trackingUrl: z.string().trim().max(2000).url().regex(/^https?:\/\//i).optional().or(z.literal('')).default(''),
}).refine((value) => new Set(value.items.map((item) => item.orderItemId)).size === value.items.length, 'duplicate_order_item');

function isOrderDeletionMigrationMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === '42703'
    && /\bdeleted_at\b/.test(error.message);
}

async function deleteOrders(db: Db, tenant: Tenant, orderIds: string[]) {
  const ids = [...new Set(orderIds.map(id => id.toLowerCase()))];
  return db.transaction().execute(async (trx) => {
    const orders = await trx.selectFrom('orders').select(['id', 'order_number', 'deleted_at'])
      .where('store_id', '=', tenant.storeId).where('id', 'in', ids).orderBy('id').forUpdate().execute();
    if (orders.length !== ids.length) return null;
    const active = orders.filter(order => !order.deleted_at);
    if (active.length) {
      await trx.updateTable('orders').set({ deleted_at: new Date() })
        .where('store_id', '=', tenant.storeId).where('id', 'in', active.map(order => order.id)).execute();
      for (const order of active) {
        await audit(trx, tenant, 'order.deleted', 'order', order.id, { orderNumber: order.order_number });
      }
    }
    return active.length;
  }).catch((error: unknown) => {
    if (isOrderDeletionMigrationMissing(error)) return 'migration_required' as const;
    throw error;
  });
}

export const orderRoutes: FastifyPluginAsync<{ db: Db; appCredentialsEncryptionKey?: string }> = async (app, { db, appCredentialsEncryptionKey }) => {
  app.get('/stores/:storeId/orders/payment-review', { preHandler: requireStore(db, 'orders:read') }, async (req, reply) => {
    const { offset, limit } = listQuery.pick({ offset: true, limit: true }).parse(req.query);
    reply.header('Cache-Control', 'private, no-store');
    return paymentReview(db, req.tenant!.storeId, offset, limit);
  });
  app.post('/stores/:storeId/orders/:orderId/cancel', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { orderId } = z.object({ storeId: z.string().uuid(), orderId: z.string().uuid() }).parse(req.params);
    const result = await db.transaction().execute(async (trx) => {
      const order = await trx.selectFrom('orders').select(['id', 'order_number', paymentMethod, 'payment_status', 'status']).where('id', '=', orderId).where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirst();
      if (!order) return { error: 'order_not_found' as const };
      if (order.status === 'cancelled') return { alreadyCancelled: true as const, order };
      if (order.status !== 'open') return { error: 'order_not_open' as const };
      if (!order.payment_method) return { error: 'provider_cancellation_required' as const };
      if (order.payment_status !== 'pending') return { error: 'order_not_pending' as const };
      await trx.updateTable('orders').set({ status: 'cancelled', payment_status: 'voided' }).where('id', '=', order.id).where('store_id', '=', tenant.storeId).execute();
      return { alreadyCancelled: false as const, order };
    });
    if ('error' in result) return reply.code(result.error === 'order_not_found' ? 404 : 409).send({ error: result.error });
    if (!result.alreadyCancelled) await audit(db, tenant, 'order.cancelled', 'order', result.order.id, { orderNumber: result.order.order_number, reason: 'unpaid_manual_payment' });
    return { ok: true, status: 'cancelled', paymentStatus: 'voided' };
  });

  app.delete('/stores/:storeId/orders/:orderId', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const { orderId } = z.object({ orderId: z.string().uuid() }).parse(req.params);
    const deleted = await deleteOrders(db, req.tenant!, [orderId]);
    if (deleted === 'migration_required') return reply.code(503).send({ error: 'order_deletion_migration_required' });
    if (deleted === null) return reply.code(404).send({ error: 'order_not_found' });
    return reply.code(204).send();
  });

  app.post('/stores/:storeId/orders/bulk-delete', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const { orderIds } = z.object({ orderIds: z.array(z.string().uuid()).min(1).max(100) }).parse(req.body);
    const deleted = await deleteOrders(db, req.tenant!, orderIds);
    if (deleted === 'migration_required') return reply.code(503).send({ error: 'order_deletion_migration_required' });
    if (deleted === null) return reply.code(404).send({ error: 'order_not_found' });
    return { deleted };
  });

  app.get('/stores/:storeId/orders/:orderId', { preHandler: requireStore(db, 'orders:read') }, async (req, reply) => {
    const { storeId } = req.tenant!;
    const { orderId } = z.object({ storeId: z.string().uuid(), orderId: z.string().uuid() }).parse(req.params);
    const order = await db.selectFrom('orders').selectAll().select([methodExpression.as('effective_method'), sql<boolean>`payment_details->>'pendingRefundId' is not null`.as('refund_pending')]).where('id', '=', orderId).where('store_id', '=', storeId).executeTakeFirst();
    if (!order) return reply.code(404).send({ error: 'order_not_found' });
    const provider = order.effective_method === 'stripe'
      ? await db.selectFrom('stripe_store_payments').select('refunded_amount_cents').where('store_id','=',storeId)
        .where('order_id','=',order.id).where('status','in',['succeeded','partially_refunded','refunded']).executeTakeFirst()
      : order.effective_method === 'paypal'
        ? await db.selectFrom('paypal_transactions').select('refunded_amount_cents').where('store_id','=',storeId)
          .where('order_id','=',order.id).where('purpose','=','store_order').where('status','in',['captured','partially_refunded','refunded']).executeTakeFirst()
        : undefined;
    const [items, fulfillments, cancellation] = await Promise.all([
      db.selectFrom('order_items').selectAll().where('order_id', '=', order.id).where('store_id', '=', storeId).orderBy('id').execute(),
      db.selectFrom('order_fulfillments').selectAll().where('order_id', '=', order.id).where('store_id', '=', storeId).orderBy('created_at', 'desc').execute(),
      order.status === 'cancelled' ? db.selectFrom('audit_logs').select('created_at')
        .where('store_id', '=', storeId).where('entity_type', '=', 'order').where('entity_id', '=', order.id)
        .where('action', '=', 'order.cancelled').orderBy('created_at', 'desc').executeTakeFirst() : undefined,
    ]);
    const fulfillmentItems = fulfillments.length ? await db.selectFrom('order_fulfillment_items').selectAll().where('store_id', '=', storeId).where('fulfillment_id', 'in', fulfillments.map((item) => item.id)).execute() : [];
    const { effective_method, ...details } = order;
    return { order: { ...details, payment_method: effective_method,
      refunded_cents: provider ? Number(provider.refunded_amount_cents) : null, cancelled_at: cancellation?.created_at ?? null, subtotal_cents: Number(order.subtotal_cents), discount_cents: Number(order.discount_cents), shipping_cents: Number(order.shipping_cents), tax_cents: Number(order.tax_cents), total_cents: Number(order.total_cents), dispute_amount_cents: order.dispute_amount_cents === null ? null : Number(order.dispute_amount_cents) }, items: items.map((item) => ({ ...item, unit_price_cents: Number(item.unit_price_cents) })), fulfillments: fulfillments.map((fulfillment) => ({ ...fulfillment, items: fulfillmentItems.filter((item) => item.fulfillment_id === fulfillment.id) })) };
  });

  app.post('/stores/:storeId/orders/:orderId/fulfill', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { orderId } = z.object({ storeId: z.string().uuid(), orderId: z.string().uuid() }).parse(req.params);
    const body = fulfillBody.parse(req.body);
    const result = await db.transaction().execute(async (trx) => {
      const order = await trx.selectFrom('orders').select(['id', 'order_number', 'payment_status', 'fulfilment_status', 'status']).where('id', '=', orderId).where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirst();
      if (!order) return { error: 'order_not_found' as const };
      if (order.status !== 'open') return { error: 'order_not_open' as const };
      if (order.payment_status !== 'paid' && order.payment_status !== 'partially_refunded') return { error: 'order_not_paid' as const };
      if (!['unfulfilled', 'partial'].includes(order.fulfilment_status)) return { error: 'order_fulfilment_not_supported' as const };
      const items = await trx.selectFrom('order_items').select(['id', 'quantity']).where('store_id', '=', tenant.storeId).where('order_id', '=', order.id).forUpdate().execute();
      if (!items.length) return { error: 'order_has_no_items' as const };
      const prior = await trx.selectFrom('order_fulfillment_items as fi').innerJoin('order_fulfillments as f', (join) => join.onRef('f.id', '=', 'fi.fulfillment_id').onRef('f.store_id', '=', 'fi.store_id'))
        .select(['fi.order_item_id', 'fi.quantity']).where('f.store_id', '=', tenant.storeId).where('f.order_id', '=', order.id).execute();
      const fulfilled = new Map<string, number>();
      for (const line of prior) fulfilled.set(line.order_item_id, (fulfilled.get(line.order_item_id) ?? 0) + line.quantity);
      for (const line of body.items) {
        const item = items.find((candidate) => candidate.id === line.orderItemId);
        if (!item) return { error: 'invalid_order_item' as const };
        if (line.quantity + (fulfilled.get(item.id) ?? 0) > item.quantity) return { error: 'fulfilment_quantity_exceeded' as const };
      }
      const fulfillment = await trx.insertInto('order_fulfillments').values({ store_id: tenant.storeId, order_id: order.id,
        tracking_company: body.trackingCompany || null, tracking_number: body.trackingNumber || null, tracking_url: body.trackingUrl || null }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('order_fulfillment_items').values(body.items.map((item) => ({ store_id: tenant.storeId, fulfillment_id: fulfillment.id, order_item_id: item.orderItemId, quantity: item.quantity }))).execute();
      for (const line of body.items) fulfilled.set(line.orderItemId, (fulfilled.get(line.orderItemId) ?? 0) + line.quantity);
      const status = items.every((item) => (fulfilled.get(item.id) ?? 0) >= item.quantity) ? 'fulfilled' : 'partial';
      await trx.updateTable('orders').set({ fulfilment_status: status }).where('id', '=', order.id).where('store_id', '=', tenant.storeId).execute();
      return { order, fulfillmentId: fulfillment.id, status };
    });
    if ('error' in result) return reply.code(result.error === 'order_not_found' ? 404 : 409).send({ error: result.error });
    await audit(db, tenant, result.status === 'fulfilled' ? 'order.fulfilled' : 'order.partially_fulfilled', 'order', result.order.id, { orderNumber: result.order.order_number, fulfillmentId: result.fulfillmentId, itemCount: body.items.length, trackingNumber: body.trackingNumber || undefined });
    const email = await sendOrderEmail(db, appCredentialsEncryptionKey, { storeId: tenant.storeId, orderId: result.order.id, key: 'order_fulfilled', idempotencyKey: `snapshop-fulfillment-${result.fulfillmentId}`, fulfillment: { trackingCompany: body.trackingCompany || null, trackingNumber: body.trackingNumber || null, trackingUrl: body.trackingUrl || null } });
    await db.updateTable('order_fulfillments').set({ notification_status: email.status, notification_message_id: email.messageId ?? null, notification_error: email.reason ?? null, notification_attempted_at: new Date(), notification_sent_at: email.status === 'sent' ? new Date() : null }).where('id', '=', result.fulfillmentId).where('store_id', '=', tenant.storeId).execute();
    return { ok: true, fulfillmentId: result.fulfillmentId, fulfilmentStatus: result.status, emailStatus: email.status, emailReason: email.reason ?? null };
  });

  app.post('/stores/:storeId/orders/:orderId/fulfillments/:fulfillmentId/notify', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { orderId, fulfillmentId } = z.object({ storeId: z.string().uuid(), orderId: z.string().uuid(), fulfillmentId: z.string().uuid() }).parse(req.params);
    const fulfillment = await db.selectFrom('order_fulfillments').selectAll().where('store_id', '=', tenant.storeId).where('order_id', '=', orderId).where('id', '=', fulfillmentId).executeTakeFirst();
    if (!fulfillment) return reply.code(404).send({ error: 'fulfillment_not_found' });
    if (fulfillment.notification_status === 'sent') return { ok: true, emailStatus: 'sent' };
    const email = await sendOrderEmail(db, appCredentialsEncryptionKey, { storeId: tenant.storeId, orderId, key: 'order_fulfilled', idempotencyKey: `snapshop-fulfillment-${fulfillment.id}`, fulfillment: { trackingCompany: fulfillment.tracking_company, trackingNumber: fulfillment.tracking_number, trackingUrl: fulfillment.tracking_url } });
    await db.updateTable('order_fulfillments').set({ notification_status: email.status, notification_message_id: email.messageId ?? null, notification_error: email.reason ?? null, notification_attempted_at: new Date(), notification_sent_at: email.status === 'sent' ? new Date() : null }).where('id', '=', fulfillment.id).where('store_id', '=', tenant.storeId).execute();
    await audit(db, tenant, 'order.fulfillment_email_retry', 'order_fulfillment', fulfillment.id, { orderId, status: email.status, reason: email.reason ?? null });
    return { ok: email.status === 'sent', emailStatus: email.status, emailReason: email.reason ?? null };
  });

  app.patch('/stores/:storeId/orders/:orderId/manual-payment', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { orderId } = z.object({ storeId: z.string().uuid(), orderId: z.string().uuid() }).parse(req.params);
    const result = await db.transaction().execute(async (trx) => {
      const order = await trx.selectFrom('orders').select(['id', paymentMethod, 'payment_status', 'order_number', 'status']).where('id', '=', orderId).where('store_id', '=', tenant.storeId).forUpdate().executeTakeFirst();
      if (!order) return { error: 'order_not_found' as const };
      if (!order.payment_method) return { error: 'not_a_manual_payment_order' as const };
      if (order.payment_status === 'paid') return { alreadyPaid: true as const, order };
      if (order.status !== 'open' || order.payment_status !== 'pending') return { error: 'order_payment_status_cannot_be_changed' as const };
      const lines = await trx.selectFrom('order_items as oi').innerJoin('product_variants as v', (join) => join.onRef('v.id', '=', 'oi.variant_id').onRef('v.store_id', '=', 'oi.store_id'))
        .innerJoin('products as p', (join) => join.onRef('p.id', '=', 'v.product_id').onRef('p.store_id', '=', 'v.store_id'))
        .select(['oi.variant_id', 'oi.quantity']).where('oi.store_id', '=', tenant.storeId).where('oi.order_id', '=', order.id).where('p.product_type', '=', 'physical').execute();
      if (!await decrementInventory(trx, tenant.storeId, lines.flatMap((line) => line.variant_id ? [{ variantId: line.variant_id, quantity: line.quantity }] : []))) return { error: 'insufficient_inventory' as const };
      await trx.updateTable('orders').set({ payment_status: 'paid', paid_at: new Date() }).where('id', '=', order.id).where('store_id', '=', tenant.storeId).execute();
      return { alreadyPaid: false as const, order };
    });
    if ('error' in result) return reply.code(result.error === 'order_not_found' ? 404 : 409).send({ error: result.error });
    if (result.alreadyPaid) return { ok: true, paymentStatus: 'paid' };
    const order = result.order;
    await audit(db, tenant, 'order.manual_payment_confirmed', 'order', order.id, { orderNumber: order.order_number, paymentMethod: order.payment_method });
    const email = await sendOrderEmail(db, appCredentialsEncryptionKey, { storeId: tenant.storeId, orderId: order.id, key: 'payment_confirmation', idempotencyKey: `snapshop-payment-confirmation-${order.id}` });
    return { ok: true, paymentStatus: 'paid', emailStatus: email.status, emailReason: email.reason ?? null };
  });
  app.get('/stores/:storeId/order-products', { preHandler: requireStore(db, 'orders:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const result = await sql<{ variant_id: string; product_title: string; variant_title: string; sku: string | null; price_cents: string; currency: string }>`
      select v.id::text as variant_id, p.title as product_title, v.title as variant_title, v.sku, v.price_cents::text as price_cents, s.currency
      from product_variants v
      join products p on p.id = v.product_id and p.store_id = v.store_id
      join stores s on s.id = p.store_id
      where v.store_id = ${storeId}::uuid and p.status = 'active'
      order by p.title, v.position
    `.execute(db);
    return { items: result.rows.map((row) => ({ ...row, price_cents: Number(row.price_cents) })) };
  });

  app.post('/stores/:storeId/orders', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = createOrderBody.parse(req.body);
    const email = body.email || null;
    const result = await db.transaction().execute(async (trx) => {
      const variants = await trx.selectFrom('product_variants as v')
        .innerJoin('products as p', (join) => join.onRef('p.id', '=', 'v.product_id').onRef('p.store_id', '=', 'v.store_id'))
        .select(['v.id', 'v.sku', 'v.price_cents', 'p.product_type', 'p.title as product_title', 'v.title as variant_title'])
        .where('v.store_id', '=', tenant.storeId).where('p.status', '=', 'active')
        .where('v.id', 'in', body.items.map((item) => item.variantId)).execute();
      if (variants.length !== new Set(body.items.map((item) => item.variantId)).size) return null;
      if (body.paymentStatus === 'paid') {
        const physical = new Set(variants.filter(row => row.product_type === 'physical').map(row => row.id));
        const available = await decrementInventory(trx, tenant.storeId, body.items.filter(item => physical.has(item.variantId)));
        if (!available) return { error: 'insufficient_inventory' as const };
      }
      const itemRows = body.items.map((item) => {
        const variant = variants.find((row) => row.id === item.variantId)!;
        return { variant_id: variant.id, sku: variant.sku, quantity: item.quantity, unit_price_cents: variant.price_cents, title: variant.variant_title && variant.variant_title !== 'Default Title' ? `${variant.product_title} — ${variant.variant_title}` : variant.product_title };
      });
      const subtotal = itemRows.reduce((sum, item) => sum + Number(item.unit_price_cents) * item.quantity, 0);
      let customerId: string | null = null;
      if (email) {
        const existing = await trx.selectFrom('customers').select('id').where('store_id', '=', tenant.storeId).where(sql<boolean>`lower(email) = ${email}`).executeTakeFirst();
        if (existing) {
          customerId = existing.id;
          await trx.updateTable('customers').set({ first_name: body.firstName ?? null, last_name: body.lastName ?? null, phone: body.phone ?? null, updated_at: new Date() }).where('id', '=', existing.id).where('store_id', '=', tenant.storeId).execute();
        } else {
          const customer = await trx.insertInto('customers').values({ store_id: tenant.storeId, email, first_name: body.firstName ?? null, last_name: body.lastName ?? null, phone: body.phone ?? null, tags: [], accepts_marketing: false, notes: null }).returning('id').executeTakeFirstOrThrow();
          customerId = customer.id;
        }
      }
      const number = await sql<{ order_number: number }>`select app.next_order_number(${tenant.storeId}::uuid) as order_number`.execute(trx);
      const order = await trx.insertInto('orders').values({
        store_id: tenant.storeId, order_number: Number(number.rows[0]!.order_number), customer_id: customerId, email,
        currency: variants.length ? (await trx.selectFrom('stores').select('currency').where('id', '=', tenant.storeId).executeTakeFirstOrThrow()).currency : 'USD',
        subtotal_cents: subtotal, discount_cents: 0, shipping_cents: 0, tax_cents: 0, total_cents: subtotal,
        payment_method: 'Manual', payment_status: body.paymentStatus, paid_at: body.paymentStatus === 'paid' ? new Date() : null,
        fulfilment_status: 'unfulfilled', status: 'open', first_name: body.firstName ?? null, last_name: body.lastName ?? null, phone: body.phone ?? null,
      }).returning(['id', 'order_number']).executeTakeFirstOrThrow();
      await trx.insertInto('order_items').values(itemRows.map((item) => ({ ...item, store_id: tenant.storeId, order_id: order.id }))).execute();
      return { ...order, total_cents: subtotal, currency: variants.length ? (await trx.selectFrom('stores').select('currency').where('id', '=', tenant.storeId).executeTakeFirstOrThrow()).currency : 'USD' };
    });
    if (!result) return reply.code(400).send({ error: 'invalid_order_products' });
    if ('error' in result) return reply.code(409).send({ error: result.error });
    await audit(db, tenant, 'order.created_manually', 'order', result.id, { orderNumber: result.order_number, totalCents: result.total_cents, paymentStatus: body.paymentStatus });
    return reply.code(201).send({ order: result });
  });

  app.get('/stores/:storeId/orders', { preHandler: requireStore(db, 'orders:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const q = listQuery.parse(req.query);
    let query = db
      .selectFrom('orders')
      .select(['id', 'order_number', 'email', 'customer_note', paymentMethod, 'currency', 'total_cents', 'payment_status', 'fulfilment_status', 'status', 'placed_at'])
      .where('store_id', '=', storeId)
      .orderBy('placed_at', 'desc')
      .limit(q.limit)
      .offset(q.offset);
    let countQuery = db.selectFrom('orders').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id', '=', storeId);
    if (q.status) query = query.where('status', '=', q.status);
    if (q.paymentStatus) query = query.where('payment_status', '=', q.paymentStatus);
    if (q.fulfilmentStatus) query = query.where('fulfilment_status', '=', q.fulfilmentStatus);
    if (q.status) countQuery = countQuery.where('status', '=', q.status);
    if (q.paymentStatus) countQuery = countQuery.where('payment_status', '=', q.paymentStatus);
    if (q.fulfilmentStatus) countQuery = countQuery.where('fulfilment_status', '=', q.fulfilmentStatus);
    if (q.q) {
      const like = `%${q.q.replace(/[%_\\]/g, '\\$&')}%`;
      const orderNumber = /^#?\d+$/.test(q.q) ? Number(q.q.replace('#', '')) : null;
      query = query.where((eb) => eb.or([
        eb('email', 'ilike', like),
        ...(orderNumber === null ? [] : [eb('order_number', '=', orderNumber)]),
        eb.exists(eb.selectFrom('order_items').select('order_items.id').whereRef('order_items.order_id', '=', 'orders.id').where('order_items.title', 'ilike', like)),
      ]));
      countQuery = countQuery.where((eb) => eb.or([
        eb('email', 'ilike', like),
        ...(orderNumber === null ? [] : [eb('order_number', '=', orderNumber)]),
        eb.exists(eb.selectFrom('order_items').select('order_items.id').whereRef('order_items.order_id', '=', 'orders.id').where('order_items.title', 'ilike', like)),
      ]));
    }
    const canManage = req.tenant!.permissions.has('orders:write');
    const listOrders = async (deletionAvailable: boolean) => {
      const rowsQuery = deletionAvailable ? query.where('deleted_at', 'is', null) : query;
      const totalQuery = deletionAvailable ? countQuery.where('deleted_at', 'is', null) : countQuery;
      const [rows, count] = await Promise.all([rowsQuery.execute(), totalQuery.executeTakeFirstOrThrow()]);
      return {
        items: rows.map(order => ({ ...order, total_cents: Number(order.total_cents) })),
        total: Number(count.count), limit: q.limit, offset: q.offset, canManage, deletionAvailable,
      };
    };
    try {
      return await listOrders(true);
    } catch (error) {
      if (!isOrderDeletionMigrationMissing(error)) throw error;
      req.log.warn('Orders loaded without the order deletion migration');
      return listOrders(false);
    }
  });
};
