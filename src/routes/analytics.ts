import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { requireStore } from '../tenant.js';

const querySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), from: z.iso.date().optional(), to: z.iso.date().optional() })
  .refine(({ from, to }) => (!from && !to) || (!!from && !!to && from <= to), 'Provide a valid start and end date')
  .refine(({ from, to }) => !from || !to || (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 < 3650, 'Date range is too large');

function periodCondition(column: string, period: { start: Date; end: Date } | { days: number }) {
  const field = sql.ref(column);
  return 'start' in period
    ? sql`${field} >= ${period.start} and ${field} < ${period.end}`
    : sql`${field} >= now() - make_interval(days => ${period.days}) and ${field} <= now()`;
}

export const analyticsRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/analytics', { preHandler: requireStore(db, 'analytics:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const { days: presetDays, from, to } = querySchema.parse(req.query);
    const days = from && to ? Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1 : presetDays;
    const period = from && to
      ? { start: new Date(`${from}T00:00:00.000Z`), end: new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000) }
      : { days };
    const rows = await sql<{
      currency: string;
      paid_orders: string;
      partially_refunded_orders: string;
      order_value: string;
    }>`
      select trim(currency) as currency, count(*)::text as paid_orders,
        count(*) filter (where payment_status = 'partially_refunded')::text as partially_refunded_orders,
        coalesce(sum(total_cents), 0)::text as order_value
      from orders
      where store_id = ${storeId}::uuid and status <> 'cancelled'
        and payment_status in ('paid', 'partially_refunded')
        and ${periodCondition('placed_at', period)}
      group by currency order by currency`.execute(db);
    const statuses = await sql<{ payment_status: string; count: string }>`
      select payment_status, count(*)::text as count from orders
      where store_id = ${storeId}::uuid and ${periodCondition('placed_at', period)}
      group by payment_status order by payment_status`.execute(db);
    const now = new Date();
    const previousPeriod = from && to
      ? { start: new Date(Date.parse(`${from}T00:00:00.000Z`) - days * 86_400_000), end: new Date(`${from}T00:00:00.000Z`) }
      : { start: new Date(now.getTime() - days * 2 * 86_400_000), end: new Date(now.getTime() - days * 86_400_000) };
    const metricsFor = async (range: typeof period | typeof previousPeriod) => {
      const rangeStart = 'start' in range ? range.start : new Date(Date.now() - range.days * 86_400_000);
      return sql<{ orders: string; fulfilled: string; sales: string; returning: string; customers: string }>`
      select count(*) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded'))::text as orders,
        count(*) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded') and o.fulfilment_status = 'fulfilled')::text as fulfilled,
        coalesce(sum(o.total_cents) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded')),0)::text as sales,
        count(distinct lower(o.email)) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded') and exists(select 1 from orders old where old.store_id = o.store_id and lower(old.email) = lower(o.email) and old.placed_at < ${rangeStart}))::text as returning,
        count(distinct lower(o.email)) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded'))::text as customers
      from orders o where o.store_id = ${storeId}::uuid and ${periodCondition('o.placed_at', range)}`.execute(db).then((result) => result.rows[0]!);
    };
    const seriesFor = async (range: typeof period | typeof previousPeriod) => {
      const rangeStart = 'start' in range ? range.start : new Date(Date.now() - range.days * 86_400_000);
      const rangeEnd = 'end' in range ? range.end : new Date();
      const result = await sql<{ day: string; sales: string; orders: string }>`
        select to_char(d.day, 'YYYY-MM-DD') as day,
          coalesce(sum(o.total_cents) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded')),0)::text as sales,
          count(o.id) filter (where o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded'))::text as orders
        from generate_series(${rangeStart}::date::timestamp, (${rangeEnd}::date - 1)::timestamp, interval '1 day') d(day)
        left join orders o on o.store_id = ${storeId}::uuid and date_trunc('day',o.placed_at) = d.day
        group by d.day order by d.day`.execute(db);
      return result.rows.map((row) => ({ date: row.day, sales: Number(row.sales), orders: Number(row.orders), averageOrderValue: Number(row.orders) > 0 ? Math.round(Number(row.sales) / Number(row.orders)) : 0 }));
    };
    const [currentMetrics, previousMetrics, series, previousSeries, breakdown, topProducts, channels, store] = await Promise.all([
      metricsFor(period), metricsFor(previousPeriod), seriesFor(period), seriesFor(previousPeriod),
      sql<{ gross: string; discounts: string; shipping: string; tax: string; total: string }>`select
        coalesce(sum(subtotal_cents),0)::text as gross, coalesce(sum(discount_cents),0)::text as discounts,
        coalesce(sum(shipping_cents),0)::text as shipping, coalesce(sum(tax_cents),0)::text as tax,
        coalesce(sum(total_cents),0)::text as total from orders where store_id = ${storeId}::uuid and status <> 'cancelled' and payment_status in ('paid','partially_refunded') and ${periodCondition('placed_at',period)}`.execute(db),
      sql<{ title: string; units: string; sales: string }>`select title, sum(quantity)::text as units, sum(quantity * unit_price_cents)::text as sales from order_items oi join orders o on o.id = oi.order_id and o.store_id = oi.store_id where o.store_id = ${storeId}::uuid and o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded') and ${periodCondition('o.placed_at',period)} group by title order by sum(quantity * unit_price_cents) desc limit 8`.execute(db),
      sql<{ source: string; visitors: string }>`select coalesce(nullif(split_part(properties->>'referrer','/',3),''),'Direct') as source, count(distinct session_id)::text as visitors from analytics_events where store_id = ${storeId}::uuid and type = 'page_view' and ${periodCondition('created_at',period)} group by source order by count(distinct session_id) desc limit 6`.execute(db),
      db.selectFrom('stores').select(['currency']).where('id','=',storeId).executeTakeFirstOrThrow(),
    ]);
    const currentMetric = currentMetrics;
    const percent = (value: number, previous: number) => previous === 0 ? null : Math.round(((value - previous) / previous) * 1000) / 10;
    return {
      days,
      currency: store.currency.trim(),
      sales: rows.rows.map((row) => ({
        currency: row.currency,
        paidOrders: Number(row.paid_orders),
        partiallyRefundedOrders: Number(row.partially_refunded_orders),
        orderValueCents: Number(row.order_value),
      })),
      paymentStatuses: statuses.rows.map((row) => ({ status: row.payment_status, count: Number(row.count) })),
      metrics: {
        totalSalesCents: Number(currentMetric.sales), salesChange: percent(Number(currentMetric.sales), Number(previousMetrics.sales)),
        orders: Number(currentMetric.orders), ordersChange: percent(Number(currentMetric.orders), Number(previousMetrics.orders)),
        fulfilled: Number(currentMetric.fulfilled), returningCustomerRate: Number(currentMetric.customers) > 0 ? Math.round(Number(currentMetric.returning) / Number(currentMetric.customers) * 1000) / 10 : null,
        averageOrderValueCents: Number(currentMetric.orders) > 0 ? Math.round(Number(currentMetric.sales) / Number(currentMetric.orders)) : 0,
      },
      series, previousSeries,
      breakdown: Object.fromEntries(Object.entries(breakdown.rows[0] ?? {}).map(([key,value]) => [key,Number(value)])),
      topProducts: topProducts.rows.map((row) => ({ title: row.title, units: Number(row.units), salesCents: Number(row.sales) })),
      channels: channels.rows.map((row) => ({ source: row.source, visitors: Number(row.visitors) })),
      refundNote: 'Refund amounts are not recorded yet. Sales totals show recorded paid order values before refund adjustments.',
    };
  });

  app.get('/stores/:storeId/analytics/live-view', { preHandler: requireStore(db, 'analytics:read') }, async (req) => {
    const { storeId } = req.tenant!;
    const [metrics, minutes, pages, activity, sales] = await Promise.all([
      sql<{ visitors: string; active: string }>`select
        count(distinct session_id) filter (where type = 'page_view')::text as visitors,
        count(distinct session_id) filter (where type = 'page_view' and created_at >= now() - interval '5 minutes')::text as active
        from analytics_events where store_id = ${storeId}::uuid and created_at >= now() - interval '30 minutes'`.execute(db),
      sql<{ minute: string; visitors: string }>`select to_char(m.minute, 'HH24:MI') as minute, count(distinct e.session_id)::text as visitors
        from generate_series(date_trunc('minute', now()) - interval '29 minutes', date_trunc('minute', now()), interval '1 minute') m(minute)
        left join analytics_events e on e.store_id = ${storeId}::uuid and e.type = 'page_view' and date_trunc('minute', e.created_at) = m.minute
        group by m.minute order by m.minute`.execute(db),
      sql<{ path: string | null; visitors: string }>`with latest as (
        select distinct on (session_id) session_id, properties->>'path' as path from analytics_events
        where store_id = ${storeId}::uuid and type = 'page_view' and created_at >= now() - interval '30 minutes'
        order by session_id, created_at desc
      ) select path, count(*)::text as visitors from latest group by path order by count(*) desc limit 8`.execute(db),
      sql<{ type: string; count: string }>`select type, count(*)::text as count from analytics_events where store_id = ${storeId}::uuid and created_at >= now() - interval '30 minutes' group by type order by type`.execute(db),
      sql<{ orders: string; total: string }>`select count(*)::text as orders, coalesce(sum(total_cents),0)::text as total from orders where store_id = ${storeId}::uuid and status <> 'cancelled' and payment_status in ('paid','partially_refunded') and placed_at >= now() - interval '30 minutes'`.execute(db),
    ]);
    return {
      visitorsLast30Minutes: Number(metrics.rows[0]?.visitors ?? 0), activeVisitors: Number(metrics.rows[0]?.active ?? 0),
      visitorsByMinute: minutes.rows.map((row) => ({ minute: row.minute, visitors: Number(row.visitors) })),
      activePages: pages.rows.map((row) => ({ path: row.path || '/', visitors: Number(row.visitors) })),
      events: activity.rows.map((row) => ({ type: row.type, count: Number(row.count) })),
      salesLast30Minutes: { orders: Number(sales.rows[0]?.orders ?? 0), totalCents: Number(sales.rows[0]?.total ?? 0) },
      refreshedAt: new Date().toISOString(),
    };
  });

  app.get('/stores/:storeId/analytics/reports', { preHandler: requireStore(db, 'analytics:read') }, async (req) => {
    const tenant = req.tenant!;
    const query = querySchema.extend({ report: z.enum(['sales_over_time', 'sales_by_product', 'orders', 'traffic_by_source', 'conversion_funnel']).default('sales_over_time') }).parse(req.query);
    const days = query.from && query.to ? Math.floor((Date.parse(`${query.to}T00:00:00Z`) - Date.parse(`${query.from}T00:00:00Z`)) / 86_400_000) + 1 : query.days;
    const period = query.from && query.to ? { start: new Date(`${query.from}T00:00:00.000Z`), end: new Date(Date.parse(`${query.to}T00:00:00.000Z`) + 86_400_000) } : { days };
    const condition = (column: string) => periodCondition(column, period);
    if (query.report === 'sales_over_time') {
      const rows = await sql<{ day: string; orders: string; total_cents: string }>`select to_char(date_trunc('day',o.placed_at),'YYYY-MM-DD') as day, count(*)::text as orders, coalesce(sum(o.total_cents),0)::text as total_cents from orders o where o.store_id = ${tenant.storeId}::uuid and o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded') and ${condition('o.placed_at')} group by date_trunc('day',o.placed_at) order by date_trunc('day',o.placed_at) desc limit 500`.execute(db);
      return { report: query.report, rows: rows.rows.map((row) => ({ date: row.day, orders: Number(row.orders), salesCents: Number(row.total_cents) })) };
    }
    if (query.report === 'sales_by_product') {
      const rows = await sql<{ title: string; units: string; sales_cents: string }>`select oi.title, sum(oi.quantity)::text as units, sum(oi.quantity * oi.unit_price_cents)::text as sales_cents from order_items oi join orders o on o.id = oi.order_id and o.store_id = oi.store_id where o.store_id = ${tenant.storeId}::uuid and o.status <> 'cancelled' and o.payment_status in ('paid','partially_refunded') and ${condition('o.placed_at')} group by oi.title order by sum(oi.quantity * oi.unit_price_cents) desc limit 500`.execute(db);
      return { report: query.report, rows: rows.rows.map((row) => ({ product: row.title, units: Number(row.units), salesCents: Number(row.sales_cents) })) };
    }
    if (query.report === 'orders') {
      const rows = await sql<{ order_number: number; placed_at: Date; currency: string; total_cents: string; payment_status: string; fulfilment_status: string }>`select order_number, placed_at, currency, total_cents::text, payment_status, fulfilment_status from orders where store_id = ${tenant.storeId}::uuid and ${condition('placed_at')} order by placed_at desc limit 500`.execute(db);
      return { report: query.report, rows: rows.rows.map((row) => ({ order: row.order_number, date: row.placed_at.toISOString(), currency: row.currency.trim(), totalCents: Number(row.total_cents), paymentStatus: row.payment_status, fulfilmentStatus: row.fulfilment_status })) };
    }
    if (query.report === 'traffic_by_source') {
      const rows = await sql<{ source: string; visitors: string; page_views: string }>`select coalesce(nullif(split_part(properties->>'referrer','/',3),''),'Direct') as source, count(distinct session_id)::text as visitors, count(*)::text as page_views from analytics_events where store_id = ${tenant.storeId}::uuid and type = 'page_view' and ${condition('created_at')} group by source order by count(distinct session_id) desc limit 100`.execute(db);
      return { report: query.report, rows: rows.rows.map((row) => ({ source: row.source, visitors: Number(row.visitors), pageViews: Number(row.page_views) })) };
    }
    const rows = await sql<{ type: string; visitors: string }>`select type, count(distinct session_id)::text as visitors from analytics_events where store_id = ${tenant.storeId}::uuid and ${condition('created_at')} group by type`.execute(db);
    const counts = new Map(rows.rows.map((row) => [row.type, Number(row.visitors)]));
    const steps = [['Store visits', 'page_view'], ['Product views', 'product_view'], ['Added to cart', 'add_to_cart'], ['Checkout started', 'checkout_started'], ['Orders placed', 'order_placed']] as const;
    return { report: query.report, rows: steps.map(([step, type]) => ({ step, visitors: counts.get(type) ?? 0 })) };
  });
};
