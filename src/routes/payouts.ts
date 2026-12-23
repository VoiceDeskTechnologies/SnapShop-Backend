import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';
import { getSnapPaymentsPayoutProvider, unavailablePayoutCapabilities } from '../payouts/provider.js';

async function isSnapPaymentsEnabled(db: Db, storeId: string) {
  const row = await db.selectFrom('store_configuration').select('settings').where('store_id', '=', storeId).where('section', '=', 'payments').executeTakeFirst();
  const settings = row?.settings && typeof row.settings === 'object' ? row.settings as Record<string, unknown> : {};
  return settings.payment_snap_enabled === true || settings.payment_snap_enabled === 'true';
}

async function requireSnapPayments(db: Db, storeId: string, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
  if (await isSnapPaymentsEnabled(db, storeId)) return true;
  reply.code(404).send({ error: 'not_found' });
  return false;
}

export const payoutRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/payouts/capabilities', { preHandler: requireStore(db, 'settings:read') }, async (req, reply) => {
    const storeId = req.tenant!.storeId;
    if (!await requireSnapPayments(db, storeId, reply)) return;
    const provider = getSnapPaymentsPayoutProvider();
    return { enabled: true, provider: provider?.capabilities ?? unavailablePayoutCapabilities };
  });

  app.get('/stores/:storeId/payouts/overview', { preHandler: requireStore(db, 'settings:read') }, async (req, reply) => {
    const storeId = req.tenant!.storeId;
    if (!await requireSnapPayments(db, storeId, reply)) return;
    const rows = await sql<{
      currency: string; total_earnings_cents: string; available_cents: string; pending_cents: string; reserved_cents: string;
      paid_out_cents: string; refund_deductions_cents: string; chargeback_deductions_cents: string; processing_fees_cents: string;
      platform_fees_cents: string; other_adjustments_cents: string; negative_balance_cents: string;
    }>`select a.currency,
      coalesce(sum(case when a.account_code='merchant_earnings' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as total_earnings_cents,
      coalesce(sum(case when a.account_code='merchant_available' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as available_cents,
      coalesce(sum(case when a.account_code='merchant_pending' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as pending_cents,
      coalesce(sum(case when a.account_code='merchant_reserved' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as reserved_cents,
      coalesce(sum(case when a.account_code='merchant_paid_out' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as paid_out_cents,
      coalesce(sum(case when a.account_code='refund_deductions' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as refund_deductions_cents,
      coalesce(sum(case when a.account_code='chargeback_deductions' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as chargeback_deductions_cents,
      coalesce(sum(case when a.account_code='processing_fees' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as processing_fees_cents,
      coalesce(sum(case when a.account_code='snapshop_platform_fees' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as platform_fees_cents,
      coalesce(sum(case when a.account_code='other_adjustments' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as other_adjustments_cents,
      coalesce(sum(case when a.account_code='negative_balance' then (case when e.side=a.normal_side then e.amount_cents else -e.amount_cents end) else 0 end),0)::text as negative_balance_cents
      from financial_ledger_accounts a left join financial_ledger_entries e on e.account_id=a.id and e.store_id=a.store_id
      where a.store_id=${storeId}::uuid group by a.currency order by a.currency`.execute(db);
    const schedule = await sql<{ frequency: string; weekday: number | null; monthday: number | null; next_run_at: Date | null }>`select frequency, weekday, monthday, next_run_at from payout_schedules where store_id=${storeId}::uuid`.execute(db);
    const destination = await sql<{ masked_label: string; verification_status: string }>`select masked_label, verification_status from payout_destinations where store_id=${storeId}::uuid and is_default=true limit 1`.execute(db);
    return { providerConfigured: Boolean(getSnapPaymentsPayoutProvider()), currencies: rows.rows, schedule: schedule.rows[0] ?? null, destination: destination.rows[0] ?? null };
  });

  app.get('/stores/:storeId/payouts/transactions', { preHandler: requireStore(db, 'settings:read') }, async (req, reply) => {
    const storeId = req.tenant!.storeId;
    if (!await requireSnapPayments(db, storeId, reply)) return;
    const query = z.object({ type: z.string().max(40).optional(), from: z.string().date().optional(), to: z.string().date().optional(), limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(10000).default(0) }).parse(req.query);
    const result = await sql<{ id: string; event_type: string; provider_reference: string | null; order_id: string | null; currency: string; occurred_at: Date; metadata: unknown; debit_cents: string; credit_cents: string }>`select t.id::text, t.event_type, t.provider_reference, t.order_id::text, t.currency, t.occurred_at, t.metadata,
      coalesce(sum(e.amount_cents) filter (where e.side='debit'),0)::text as debit_cents,
      coalesce(sum(e.amount_cents) filter (where e.side='credit'),0)::text as credit_cents
      from financial_ledger_transactions t join financial_ledger_entries e on e.transaction_id=t.id and e.store_id=t.store_id
      where t.store_id=${storeId}::uuid and (${query.type ?? null}::text is null or t.event_type=${query.type ?? null})
      and (${query.from ?? null}::date is null or t.occurred_at >= ${query.from ?? null}::date)
      and (${query.to ?? null}::date is null or t.occurred_at < (${query.to ?? null}::date + interval '1 day'))
      group by t.id order by t.occurred_at desc limit ${query.limit} offset ${query.offset}`.execute(db);
    return { transactions: result.rows, limit: query.limit, offset: query.offset };
  });

  app.get('/stores/:storeId/payouts/history', { preHandler: requireStore(db, 'settings:read') }, async (req, reply) => {
    const storeId = req.tenant!.storeId;
    if (!await requireSnapPayments(db, storeId, reply)) return;
    const result = await sql<{ id: string; amount_cents: string; fee_cents: string; currency: string; status: string; provider_reference: string | null; failure_reason: string | null; scheduled_at: Date | null; submitted_at: Date | null; expected_arrival_at: Date | null; paid_at: Date | null; created_at: Date; masked_label: string }>`select p.id::text,p.amount_cents::text,p.fee_cents::text,p.currency,p.status,p.provider_reference,p.failure_reason,p.scheduled_at,p.submitted_at,p.expected_arrival_at,p.paid_at,p.created_at,d.masked_label
      from payout_requests p join payout_destinations d on d.id=p.destination_id and d.store_id=p.store_id
      where p.store_id=${storeId}::uuid order by p.created_at desc limit 100`.execute(db);
    return { payouts: result.rows };
  });

  app.post('/stores/:storeId/payouts/request', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const storeId = req.tenant!.storeId;
    if (!await requireSnapPayments(db, storeId, reply)) return;
    const provider = getSnapPaymentsPayoutProvider();
    if (!provider?.capabilities.manualPayouts) return reply.code(503).send({ error: 'payout_provider_unavailable', message: 'Payout requests are disabled until Snap Payments has an approved payout provider.' });
    const body = z.object({ amountCents: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/), destinationId: z.string().uuid(), idempotencyKey: z.string().min(16).max(200) }).parse(req.body);
    // Implementations must reserve available ledger funds under a row lock before invoking the provider.
    const tenant = req.tenant!;
    await audit(db, tenant, 'payout.request_blocked', 'payout', body.idempotencyKey, { reason: 'provider_capability_disabled' });
    return reply.code(503).send({ error: 'payout_provider_unavailable' });
  });
};
