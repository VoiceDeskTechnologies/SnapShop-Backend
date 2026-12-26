import { sql } from 'kysely';
import type { Db } from '../db/index.js';

// One snapshot keeps the summary and the page of exceptions consistent.
// Count only settled attempts. An abandoned retry is not a second charge.
export async function paymentReview(db: Db, storeId: string, offset: number, limit: number) {
  const result = await sql<{
    checked: number; flagged: number;
    totals: { provider: string; currency: string; orders: number; gross: string; refunds: string; net: string }[];
    items: { id: string; number: number; provider: string | null; issues: string[]; placed: string }[];
  }>`
    with settled as (
      select order_id, 'stripe' as provider, currency, amount_cents, refunded_amount_cents, status
      from stripe_store_payments where store_id = ${storeId}::uuid
        and status in ('succeeded','partially_refunded','refunded')
      union all
      select order_id, 'paypal', currency, amount_cents, refunded_amount_cents, status
      from paypal_transactions where store_id = ${storeId}::uuid and purpose = 'store_order'
        and status in ('captured','partially_refunded','refunded')
    ), payments as (
      select order_id, count(*) as attempts, min(provider) as provider, min(currency) as currency,
        min(amount_cents) as gross, min(refunded_amount_cents) as refunds, min(status) as status
      from settled group by order_id
    ), receipts as (
      select r.order_id, sum(r.amount_cents) as amount, bool_and(r.currency = o.currency) as same_currency
      from payment_provider_refunds r
      join orders o on o.id = r.order_id and o.store_id = ${storeId}::uuid
      where r.store_id = ${storeId}::uuid and r.provider = 'paypal'
      group by r.order_id
    ), reviewed as (
      select o.id, o.order_number as number, o.placed_at as placed, trim(o.currency) as currency,
        case when p.attempts = 1 then p.provider end as provider, p.gross, p.refunds,
        array_remove(array[
          case when p.attempts is null then 'missing_payment' end,
          case when p.attempts > 1 then 'multiple_payments' end,
          case when p.attempts = 1 and o.payment_method is distinct from p.provider then 'method' end,
          case when p.attempts = 1 and o.currency <> p.currency then 'currency' end,
          case when p.attempts = 1 and o.total_cents <> p.gross then 'amount' end,
          case when p.attempts = 1 and p.refunds > p.gross then 'excess_refund' end,
          case when p.attempts = 1 and (o.payment_status <> case
            when p.refunds = 0 then 'paid' when p.refunds = p.gross then 'refunded' else 'partially_refunded' end
            or p.status <> case when p.refunds = 0 then case when p.provider = 'stripe' then 'succeeded' else 'captured' end
              when p.refunds = p.gross then 'refunded' else 'partially_refunded' end) then 'status' end,
          case when p.attempts = 1 and p.provider = 'paypal'
            and (coalesce(r.amount, 0) <> p.refunds or not r.same_currency) then 'refund_records' end,
          case when o.payment_details->>'pendingRefundId' is not null then 'pending_refund' end
        ], null) as issues
      from orders o left join payments p on p.order_id = o.id left join receipts r on r.order_id = o.id
      where o.store_id = ${storeId}::uuid and (p.attempts is not null or (
        o.payment_status in ('paid','refunded','partially_refunded')
        and (o.payment_method is null or o.payment_method in ('stripe','paypal'))
        and coalesce(o.payment_details->>'kind','') not in ('custom','bank_transfer')
        and not exists (select 1 from audit_logs a where a.store_id = o.store_id and a.entity_type = 'order'
          and a.entity_id = o.id::text and a.action = 'order.created_manually')
      ))
    ), matched as (
      select provider, currency, count(*)::int as orders, sum(gross)::text as gross,
        sum(refunds)::text as refunds, sum(gross - refunds)::text as net
      from reviewed where cardinality(issues) = 0 group by provider, currency
    ), page as (
      select id, number, placed, provider, issues from reviewed where cardinality(issues) > 0
      order by placed desc, id desc limit ${limit} offset ${offset}
    )
    select count(*)::int as checked, (count(*) filter (where cardinality(issues) > 0))::int as flagged,
      coalesce((select json_agg(m order by currency, provider) from matched m), '[]') as totals,
      coalesce((select json_agg(p order by placed desc, id desc) from page p), '[]') as items
    from reviewed
  `.execute(db);
  return { ...result.rows[0]!, offset, limit };
}
