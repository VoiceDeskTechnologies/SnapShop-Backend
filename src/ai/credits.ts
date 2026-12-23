import type { Db } from '../db/index.js';

export class CreditGateError extends Error {
  constructor(readonly code: 'plan_not_active' | 'credits_not_configured' | 'operation_not_configured' | 'insufficient_credits') {
    super(code);
    this.name = 'CreditGateError';
  }
}

function addMonthsClamped(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const day = date.getUTCDate();
  const targetLastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, targetLastDay), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}

function currentCreditWindow(start: Date, subscriptionEnd: Date, now: Date) {
  let months = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + now.getUTCMonth() - start.getUTCMonth();
  let periodStart = addMonthsClamped(start, months);
  if (periodStart > now) {
    months -= 1;
    periodStart = addMonthsClamped(start, months);
  }
  const nextMonth = addMonthsClamped(start, months + 1);
  return { periodStart, periodEnd: nextMonth < subscriptionEnd ? nextMonth : subscriptionEnd };
}

export async function reserveCredits(db: Db, input: { storeId: string; actorId: string; conversationId: string | null; operation: string; requestKey: string }) {
  return db.transaction().execute(async (trx) => {
    const now = new Date();
    const plan = await trx.selectFrom('platform_subscriptions as s')
      .innerJoin('platform_plan_entitlements as e', 'e.plan_id', 's.plan_id')
      .select(['s.started_at', 's.current_period_end', 's.status', 'e.monthly_ai_credits'])
      .where('s.store_id', '=', input.storeId)
      .where('s.status', 'in', ['active', 'trialing'])
      .where((eb) => eb.or([eb('s.current_period_end', 'is', null), eb('s.current_period_end', '>', now)]))
      .forUpdate().executeTakeFirst();
    if (!plan) throw new CreditGateError('plan_not_active');
    if (plan.monthly_ai_credits === null) throw new CreditGateError('credits_not_configured');
    const cost = await trx.selectFrom('ai_operation_costs').select(['credits'])
      .where('operation', '=', input.operation).where('enabled', '=', true).executeTakeFirst();
    if (!cost) throw new CreditGateError('operation_not_configured');
    if (!plan.current_period_end) throw new CreditGateError('plan_not_active');
    const window = currentCreditWindow(plan.started_at, plan.current_period_end, now);

    let balance = await trx.selectFrom('ai_credit_balances').selectAll().where('store_id', '=', input.storeId).forUpdate().executeTakeFirst();
    if (!balance || balance.period_start.getTime() !== window.periodStart.getTime() || balance.period_end.getTime() !== window.periodEnd.getTime()) {
      if (balance && balance.reserved > 0) throw new CreditGateError('credits_not_configured');
      await trx.insertInto('ai_credit_balances').values({ store_id: input.storeId, period_start: window.periodStart, period_end: window.periodEnd, allowance: plan.monthly_ai_credits, available: plan.monthly_ai_credits, reserved: 0 })
        .onConflict((oc) => oc.column('store_id').doUpdateSet({ period_start: window.periodStart, period_end: window.periodEnd, allowance: plan.monthly_ai_credits!, available: plan.monthly_ai_credits!, reserved: 0, updated_at: now })).execute();
      balance = await trx.selectFrom('ai_credit_balances').selectAll().where('store_id', '=', input.storeId).forUpdate().executeTakeFirstOrThrow();
    }
    if (balance.available < cost.credits) throw new CreditGateError('insufficient_credits');
    await trx.updateTable('ai_credit_balances').set({ available: balance.available - cost.credits, reserved: balance.reserved + cost.credits, updated_at: now }).where('store_id', '=', input.storeId).execute();
    const ledger = await trx.insertInto('ai_credit_ledger').values({ store_id: input.storeId, actor_user_id: input.actorId, conversation_id: input.conversationId, request_key: input.requestKey, operation: input.operation, credits: cost.credits, status: 'reserved' }).returning('id').executeTakeFirstOrThrow();
    return { ledgerId: ledger.id, credits: cost.credits };
  });
}

export async function settleCredits(db: Db, input: { ledgerId: string; storeId: string; provider?: string; model?: string; usage?: Record<string, unknown> }) {
  await db.transaction().execute(async (trx) => {
    const ledger = await trx.selectFrom('ai_credit_ledger').select(['credits', 'status']).where('id', '=', input.ledgerId).where('store_id', '=', input.storeId).forUpdate().executeTakeFirst();
    if (!ledger || ledger.status !== 'reserved') return;
    await trx.updateTable('ai_credit_ledger').set({ status: 'consumed', provider: input.provider ?? null, model: input.model ?? null, usage_metadata: input.usage ?? {}, updated_at: new Date() }).where('id', '=', input.ledgerId).execute();
    await trx.updateTable('ai_credit_balances').set((eb) => ({ reserved: eb('reserved', '-', ledger.credits), updated_at: new Date() })).where('store_id', '=', input.storeId).execute();
  });
}

export async function refundCredits(db: Db, input: { ledgerId: string; storeId: string }) {
  await db.transaction().execute(async (trx) => {
    const ledger = await trx.selectFrom('ai_credit_ledger').select(['credits', 'status']).where('id', '=', input.ledgerId).where('store_id', '=', input.storeId).forUpdate().executeTakeFirst();
    if (!ledger || ledger.status !== 'reserved') return;
    await trx.updateTable('ai_credit_ledger').set({ status: 'refunded', updated_at: new Date() }).where('id', '=', input.ledgerId).execute();
    await trx.updateTable('ai_credit_balances').set((eb) => ({ available: eb('available', '+', ledger.credits), reserved: eb('reserved', '-', ledger.credits), updated_at: new Date() })).where('store_id', '=', input.storeId).execute();
  });
}
