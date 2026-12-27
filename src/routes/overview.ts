import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const querySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), from: z.iso.date().optional(), to: z.iso.date().optional() })
  .refine(({ from, to }) => (!from && !to) || (!!from && !!to && from <= to), 'Provide a valid start and end date')
  .refine(({ from, to }) => !from || !to || (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 < 3650, 'Date range is too large');

type Period = { start: Date; end: Date } | { fromDays: number; toDays: number };
function periodCondition(column: string, period: Period) {
  const field = sql.ref(column);
  return 'start' in period
    ? sql`${field} >= ${period.start} and ${field} < ${period.end}`
    : sql`${field} >= now() - make_interval(days => ${period.fromDays}) and ${field} < now() - make_interval(days => ${period.toDays})`;
}

const PAID = sql`o.payment_status in ('paid', 'partially_refunded') and o.status <> 'cancelled'`;

function pctChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export const overviewRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  // Only the three navigation indicators, with the same permissions as their source routes.
  app.get('/stores/:storeId/workspace-summary', { preHandler: requireStore(db) }, async (req) => {
    const { storeId, permissions } = req.tenant!;
    const result = await sql<{ open_orders: string; published: boolean; payments: boolean }>`
      select
        case when ${permissions.has('analytics:read')} then
          (select count(*) from orders where store_id = ${storeId}::uuid
            and status = 'open' and fulfilment_status = 'unfulfilled')
          else 0 end::text as open_orders,
        ${permissions.has('themes:manage')} and exists (
          select 1 from storefronts where store_id = ${storeId}::uuid and published_at is not null
        ) as published,
        ${permissions.has('settings:read')} and exists (
          select 1 from store_configuration where store_id = ${storeId}::uuid
            and section = 'payments' and settings->>'payment_snap_enabled' = 'true'
        ) as payments`.execute(db);
    const row = result.rows[0]!;
    return { openOrders: Number(row.open_orders), storefrontPublished: row.published, snapPaymentsEnabled: row.payments };
  });

  // All figures come from stored orders and tracked analytics events; nothing is estimated.
  app.get('/stores/:storeId/overview', { preHandler: requireStore(db, 'analytics:read') }, async (req) => {
    const { storeId, permissions } = req.tenant!;
    const { days: presetDays, from, to } = querySchema.parse(req.query);
    const days = from && to ? Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1 : presetDays;
    const current: Period = from && to
      ? { start: new Date(`${from}T00:00:00.000Z`), end: new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000) }
      : { fromDays: days, toDays: 0 };
    const previous: Period = from && to
      ? { start: new Date(Date.parse(`${from}T00:00:00.000Z`) - days * 86_400_000), end: new Date(`${from}T00:00:00.000Z`) }
      : { fromDays: days * 2, toDays: days };

    const salesFor = async (period: Period) => {
      const r = await sql<{ sales: string; orders: string }>`
        select coalesce(sum(o.total_cents), 0)::text as sales, count(*)::text as orders
        from orders o
        where o.store_id = ${storeId}::uuid and ${PAID}
          and ${periodCondition('o.placed_at', period)}`.execute(db);
      return { sales: Number(r.rows[0]!.sales), orders: Number(r.rows[0]!.orders) };
    };
    const visitorsFor = async (period: Period) => {
      const r = await sql<{ n: string }>`
        select count(distinct session_id)::text as n from analytics_events
        where store_id = ${storeId}::uuid and type = 'page_view'
          and ${periodCondition('created_at', period)}`.execute(db);
      return Number(r.rows[0]!.n);
    };

    const [cur, prev, curVisitors, prevVisitors] = await Promise.all([
      salesFor(current),
      salesFor(previous),
      visitorsFor(current),
      visitorsFor(previous),
    ]);
    const conversion = (orders: number, visitors: number) => (visitors > 0 ? Math.round((orders / visitors) * 10000) / 100 : null);
    const curConv = conversion(cur.orders, curVisitors);
    const prevConv = conversion(prev.orders, prevVisitors);

    const seriesFor = async (period: Period) => {
      const r = 'start' in period ? await sql<{ day: string; sales: string }>`
        select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(sum(o.total_cents) filter (where ${PAID}), 0)::text as sales
        from generate_series(${period.start}::date::timestamp, (${period.end}::date - 1)::timestamp, interval '1 day') as d(day)
        left join orders o on o.store_id = ${storeId}::uuid and date_trunc('day', o.placed_at) = d.day
        group by d.day order by d.day`.execute(db) : await sql<{ day: string; sales: string }>`
        select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(sum(o.total_cents) filter (where ${PAID}), 0)::text as sales
        from generate_series(
          date_trunc('day', now() - make_interval(days => ${period.fromDays - 1})),
          date_trunc('day', now() - make_interval(days => ${period.toDays})), interval '1 day') as d(day)
        left join orders o on o.store_id = ${storeId}::uuid and date_trunc('day', o.placed_at) = d.day
        group by d.day order by d.day`.execute(db);
      return r.rows.map((x) => ({ date: x.day, sales: Number(x.sales) }));
    };
    const [series, previousSeries] = await Promise.all([seriesFor(current), seriesFor(previous)]);

    const [store, recentOrders, topProducts, counts, setupSettings] = await Promise.all([
      db.selectFrom('stores').select(['currency']).where('id', '=', storeId).executeTakeFirstOrThrow(),
      permissions.has('orders:read') ? db
          .selectFrom('orders')
          .select(['id', 'order_number', 'email', 'total_cents', 'currency', 'payment_status', 'fulfilment_status', 'placed_at'])
          .where('store_id', '=', storeId)
          .orderBy('placed_at', 'desc')
          .limit(5)
          .execute()
        : [],
      permissions.has('orders:read') ? sql<{ title: string; revenue: string; units: string }>`
            select oi.title, sum(oi.quantity * oi.unit_price_cents)::text as revenue, sum(oi.quantity)::text as units
            from order_items oi join orders o on o.id = oi.order_id
            where oi.store_id = ${storeId}::uuid and ${PAID} and ${periodCondition('o.placed_at', current)}
            group by oi.title order by sum(oi.quantity * oi.unit_price_cents) desc limit 5`.execute(db)
          .then(({ rows }) => rows.map((r) => ({ title: r.title, revenue: Number(r.revenue), units: Number(r.units) })))
        : [],
      sql<{ products: string; physical_products: string; custom_domains: string; active_zones: string; storefront_published: boolean; orders: string; open_orders: string }>`
      select
        (select count(*) from products where store_id = ${storeId}::uuid)::text as products,
        (select count(*) from products where store_id = ${storeId}::uuid and product_type = 'physical')::text as physical_products,
        (select count(*) from store_domains where store_id = ${storeId}::uuid and status = 'verified'
           and hostname not like '%.snapshop.app')::text as custom_domains,
        (select count(*) from shipping_zones where store_id = ${storeId}::uuid and active)::text as active_zones,
        coalesce((select published_at is not null from storefronts where store_id = ${storeId}::uuid), false) as storefront_published,
        (select count(*) from orders where store_id = ${storeId}::uuid)::text as orders,
        (select count(*) from orders where store_id = ${storeId}::uuid and status = 'open'
           and fulfilment_status = 'unfulfilled')::text as open_orders`.execute(db),
      sql<{ settings: { dismissedOptional?: string[] } }>`
      select settings from store_configuration where store_id = ${storeId}::uuid and section = 'general'`.execute(db),
    ]);
    const c = counts.rows[0]!;
    const dismissed = setupSettings.rows[0]?.settings.dismissedOptional ?? [];

    return {
      days,
      currency: store.currency.trim(),
      metrics: {
        totalSales: { value: cur.sales, change: pctChange(cur.sales, prev.sales) },
        orders: { value: cur.orders, change: pctChange(cur.orders, prev.orders) },
        visitors: { value: curVisitors, change: pctChange(curVisitors, prevVisitors) },
        conversionRate: {
          value: curConv,
          change: curConv !== null && prevConv !== null ? Math.round((curConv - prevConv) * 100) / 100 : null,
        },
      },
      series,
      previousSeries,
      recentOrders: recentOrders.map((o) => ({ ...o, total_cents: Number(o.total_cents) })),
      topProducts,
      unfulfilledOrders: Number(c.open_orders),
      setupChecklist: [
        { key: 'add_products', label: 'Add your first product', done: Number(c.products) > 0, href: '/products', optional: false },
        { key: 'customize_store', label: 'Customize your storefront', done: c.storefront_published, href: '/online-store/editor', optional: false },
        { key: 'connect_payments', label: 'Connect a payment provider', done: false, href: '/settings/payments', optional: false },
        ...(Number(c.physical_products) > 0 ? [{ key: 'configure_shipping', label: 'Configure shipping for physical products', done: Number(c.active_zones) > 0, href: '/settings/shipping', optional: false }] : []),
        ...(!dismissed.includes('custom_domain') ? [{ key: 'custom_domain', label: 'Connect a custom domain', done: Number(c.custom_domains) > 0, href: '/settings/domains', optional: true }] : []),
      ],
    };
  });

  app.post('/stores/:storeId/setup-checklist/:taskId/dismiss', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { taskId } = z.object({ taskId: z.enum(['custom_domain']) }).parse(req.params);
    await sql`insert into store_configuration (store_id, section, settings)
      values (${tenant.storeId}::uuid, 'general', jsonb_build_object('dismissedOptional', jsonb_build_array(${taskId}::text)))
      on conflict (store_id, section) do update set
        settings = jsonb_set(store_configuration.settings, '{dismissedOptional}',
          case when coalesce(store_configuration.settings->'dismissedOptional', '[]'::jsonb) @> to_jsonb(${taskId}::text)
            then coalesce(store_configuration.settings->'dismissedOptional', '[]'::jsonb)
            else coalesce(store_configuration.settings->'dismissedOptional', '[]'::jsonb) || to_jsonb(${taskId}::text) end, true),
        updated_at = now()`.execute(db);
    await audit(db, tenant, 'setup_checklist.optional_dismissed', 'store', tenant.storeId, { taskId });
    return reply.send({ ok: true });
  });
};
