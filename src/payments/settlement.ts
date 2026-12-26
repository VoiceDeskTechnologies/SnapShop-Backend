import type { Db } from '../db/index.js';
import { decrementInventory } from '../inventory.js';
import { sql } from 'kysely';

type InventoryLine = { variantId: string; quantity: number };

function inventoryLines(value: unknown): InventoryLine[] {
  return Array.isArray(value) ? value.filter((line): line is InventoryLine => Boolean(line) && typeof line === 'object'
    && typeof (line as { variantId?: unknown }).variantId === 'string'
    && typeof (line as { quantity?: unknown }).quantity === 'number'
    && Number.isInteger((line as { quantity: number }).quantity)
    && (line as { quantity: number }).quantity > 0) : [];
}

export async function settleStripePayment(db: Db, input: {
  paymentIntentId: string; connectedAccountId: string; amountReceived: number; currency: string;
}) {
  const payment = await db.selectFrom('stripe_store_payments as p')
    .innerJoin('store_stripe_accounts as a', 'a.store_id', 'p.store_id')
    .select(['p.id','p.store_id','p.order_id','p.amount_cents','p.currency','p.status','p.metadata','a.account_id'])
    .where('p.payment_intent_id', '=', input.paymentIntentId).executeTakeFirst();
  if (!payment || payment.account_id !== input.connectedAccountId) return { ok: false as const, error: 'payment_not_found' };
  if (Number(payment.amount_cents) !== input.amountReceived || payment.currency.trim().toUpperCase() !== input.currency.trim().toUpperCase()) {
    return { ok: false as const, error: 'payment_amount_mismatch' };
  }
  const order = await db.selectFrom('orders').select(['order_number','discount_code']).where('id', '=', payment.order_id).where('store_id', '=', payment.store_id).executeTakeFirst();
  if (!order) return { ok: false as const, error: 'order_not_found' };

  const result = await db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom('stripe_store_payments').select('status').where('id', '=', payment.id).forUpdate().executeTakeFirst();
    if (!current) return { ok: false as const, error: 'payment_not_found' };
    if (['succeeded','partially_refunded','refunded'].includes(current.status)) return { ok: true as const, alreadyCompleted: true, inventoryWarning: false };
    const locked = await trx.selectFrom('orders').select(['status','payment_status'])
      .where('store_id','=',payment.store_id).where('id','=',payment.order_id).forUpdate().executeTakeFirst();
    if (locked?.status !== 'open' || locked.payment_status !== 'pending') return { ok: false as const, error: 'order_not_pending' };
    const lines = inventoryLines(payment.metadata.inventoryLines);
    const inventoryWarning = payment.metadata.inventoryReservation !== 'at_order' && lines.length > 0
      ? !await decrementInventory(trx, payment.store_id, lines) : false;
    await trx.updateTable('stripe_store_payments').set({ status: 'succeeded', updated_at: new Date() }).where('id', '=', payment.id).execute();
    await trx.updateTable('orders').set({ payment_method: 'stripe', payment_status: 'paid', paid_at: new Date() }).where('id', '=', payment.order_id).where('store_id', '=', payment.store_id).execute();
    if (order.discount_code) await trx.updateTable('discount_codes').set((eb) => ({ usage_count: eb('usage_count', '+', 1), updated_at: new Date() }))
      .where('store_id', '=', payment.store_id).where('code', '=', order.discount_code).execute();
    return { ok: true as const, alreadyCompleted: false, inventoryWarning };
  });
  return result.ok ? { ...result, storeId:payment.store_id, orderId: payment.order_id, orderNumber: order.order_number } : result;
}

export async function settlePayPalOrder(db: Db, input: {
  paypalOrderId: string; captureId: string; amountCents: number; currency: string;
}) {
  const transaction = await db.selectFrom('paypal_transactions').selectAll()
    .where('purpose', '=', 'store_order').where('paypal_order_id', '=', input.paypalOrderId).executeTakeFirst();
  if (!transaction || !transaction.store_id || !transaction.order_id || !transaction.paypal_merchant_id) return { ok: false as const, error: 'payment_order_not_found' };
  if (Number(transaction.amount_cents) !== input.amountCents || transaction.currency.trim().toUpperCase() !== input.currency.trim().toUpperCase()) return { ok: false as const, error: 'payment_amount_mismatch' };
  const order = await db.selectFrom('orders').select(['order_number','discount_code']).where('id', '=', transaction.order_id).where('store_id', '=', transaction.store_id).executeTakeFirst();
  if (!order) return { ok: false as const, error: 'order_not_found' };
  const result = await db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom('paypal_transactions').select('status').where('id', '=', transaction.id).forUpdate().executeTakeFirst();
    if (!current) return { ok: false as const, error: 'payment_order_not_found' };
    if (['captured','partially_refunded','refunded'].includes(current.status)) return { ok: true as const, alreadyCompleted: true, inventoryWarning: false };
    const locked = await trx.selectFrom('orders').select(['status','payment_status'])
      .where('store_id','=',transaction.store_id!).where('id','=',transaction.order_id!).forUpdate().executeTakeFirst();
    if (locked?.status !== 'open' || locked.payment_status !== 'pending') return { ok: false as const, error: 'order_not_pending' };
    const lines = inventoryLines(transaction.metadata.inventoryLines);
    const inventoryWarning = transaction.metadata.inventoryReservation !== 'at_order' && lines.length > 0
      ? !await decrementInventory(trx, transaction.store_id!, lines) : false;
    await trx.updateTable('paypal_transactions').set({ status: 'captured', paypal_capture_id: input.captureId, updated_at: new Date() }).where('id', '=', transaction.id).execute();
    await trx.updateTable('orders').set({ payment_method: 'paypal', payment_status: 'paid', paypal_capture_id: input.captureId, paid_at: new Date() }).where('id', '=', transaction.order_id!).where('store_id', '=', transaction.store_id!).execute();
    if (order.discount_code) await trx.updateTable('discount_codes').set((eb) => ({ usage_count: eb('usage_count', '+', 1), updated_at: new Date() }))
      .where('store_id', '=', transaction.store_id!).where('code', '=', order.discount_code).execute();
    return { ok: true as const, alreadyCompleted: false, inventoryWarning };
  });
  return result.ok ? { ...result, storeId:transaction.store_id, orderId: transaction.order_id, orderNumber: order.order_number } : result;
}

export async function recordStripeRefund(db: Db, input: { paymentIntentId:string; connectedAccountId:string; refundedAmountCents:number; resolvedIds: string[] }) {
  const payment = await db.selectFrom('stripe_store_payments as p').innerJoin('store_stripe_accounts as a','a.store_id','p.store_id')
    .select(['p.id','p.store_id','p.order_id','p.amount_cents','p.refunded_amount_cents','a.account_id'])
    .where('p.payment_intent_id','=',input.paymentIntentId).executeTakeFirst();
  if (!payment || payment.account_id !== input.connectedAccountId) return { ok:false as const, error:'payment_not_found' };
  if (!Number.isSafeInteger(input.refundedAmountCents) || input.refundedAmountCents < 0 || input.refundedAmountCents > Number(payment.amount_cents)) return { ok:false as const, error:'refund_amount_invalid' };
  const updated = await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom('orders').select('payment_status').where('id','=',payment.order_id)
      .where('store_id','=',payment.store_id).forUpdate().executeTakeFirstOrThrow();
    if (!['paid','partially_refunded','refunded'].includes(order.payment_status)) throw new Error('payment_not_settled');
    await trx.updateTable('orders').set({ payment_details: sql`payment_details - 'pendingRefundId'` })
      .where('id','=',payment.order_id).where('store_id','=',payment.store_id)
      .where(sql<boolean>`payment_details->>'pendingRefundId' = any(${input.resolvedIds}::text[])`).execute();
    const current = await trx.selectFrom('stripe_store_payments').select(['refunded_amount_cents','amount_cents']).where('id','=',payment.id).forUpdate().executeTakeFirstOrThrow();
    const amount = Math.max(Number(current.refunded_amount_cents),input.refundedAmountCents);
    if (amount === 0) return { refundedAmountCents: 0, status: order.payment_status };
    const status = amount >= Number(current.amount_cents) ? 'refunded' : amount > 0 ? 'partially_refunded' : 'succeeded';
    await trx.updateTable('stripe_store_payments').set({ refunded_amount_cents:sql`${amount}`,status,updated_at:new Date() }).where('id','=',payment.id).execute();
    await trx.updateTable('orders').set({ payment_status:status }).where('id','=',payment.order_id).where('store_id','=',payment.store_id).execute();
    return { refundedAmountCents:amount,status };
  });
  return { ok:true as const,...updated,storeId:payment.store_id,orderId:payment.order_id };
}

export async function recordPayPalRefund(db: Db, input: { captureId:string; refundId:string; refundedAmountCents:number; currency:string }) {
  const transaction = await db.selectFrom('paypal_transactions').selectAll().where('paypal_capture_id','=',input.captureId).executeTakeFirst();
  if (!transaction || transaction.purpose !== 'store_order' || !transaction.store_id || !transaction.order_id) return { ok:false as const, error:'payment_order_not_found' };
  if (!Number.isSafeInteger(input.refundedAmountCents) || input.refundedAmountCents <= 0 || transaction.currency.trim().toUpperCase() !== input.currency.trim().toUpperCase()) return { ok:false as const, error:'refund_amount_invalid' };
  const updated = await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom('orders').select('payment_status').where('id','=',transaction.order_id!)
      .where('store_id','=',transaction.store_id!).forUpdate().executeTakeFirstOrThrow();
    if (!['paid','partially_refunded','refunded'].includes(order.payment_status)) throw new Error('payment_not_settled');
    await trx.updateTable('orders').set({ payment_details: sql`payment_details - 'pendingRefundId'` })
      .where('id','=',transaction.order_id!).where('store_id','=',transaction.store_id!)
      .where(sql<boolean>`payment_details->>'pendingRefundId' = ${input.refundId}`).execute();
    await trx.insertInto('payment_provider_refunds').values({ provider:'paypal',refund_id:input.refundId,store_id:transaction.store_id!,order_id:transaction.order_id!,amount_cents:input.refundedAmountCents,currency:input.currency.toUpperCase() })
      .onConflict((oc)=>oc.columns(['provider','refund_id']).doNothing()).execute();
    const total = await trx.selectFrom('payment_provider_refunds').select((eb)=>eb.fn.sum<string>('amount_cents').as('amount')).where('provider','=','paypal').where('order_id','=',transaction.order_id!).executeTakeFirst();
    const amount = Number(total?.amount ?? 0);
    if (amount > Number(transaction.amount_cents)) throw new Error('refund_amount_exceeds_payment');
    const status = amount >= Number(transaction.amount_cents) ? 'refunded' : 'partially_refunded';
    await trx.updateTable('paypal_transactions').set({ refunded_amount_cents:sql`${amount}`,status,updated_at:new Date() }).where('id','=',transaction.id).execute();
    await trx.updateTable('orders').set({ payment_status:status }).where('id','=',transaction.order_id!).where('store_id','=',transaction.store_id!).execute();
    return { refundedAmountCents:amount,status };
  });
  return { ok:true as const,...updated,storeId:transaction.store_id,orderId:transaction.order_id };
}

export async function recordStripeDispute(db: Db, input: { paymentIntentId:string; connectedAccountId:string; disputeId:string; status:'needs_response'|'under_review'|'won'|'lost'|'closed'; amountCents:number }) {
  const payment = await db.selectFrom('stripe_store_payments as p').innerJoin('store_stripe_accounts as a','a.store_id','p.store_id')
    .select(['p.order_id','p.store_id','a.account_id']).where('p.payment_intent_id','=',input.paymentIntentId).executeTakeFirst();
  if (!payment || payment.account_id !== input.connectedAccountId) return { ok:false as const, error:'payment_not_found' };
  await db.updateTable('orders').set({ dispute_provider:'stripe',dispute_id:input.disputeId,dispute_status:input.status,dispute_amount_cents:sql`${input.amountCents}` })
    .where('id','=',payment.order_id).where('store_id','=',payment.store_id).execute();
  return { ok:true as const,storeId:payment.store_id };
}

export async function recordPayPalDispute(db: Db, input: { captureId:string; disputeId:string; status:'needs_response'|'under_review'|'won'|'lost'|'closed'; amountCents:number }) {
  const transaction = await db.selectFrom('paypal_transactions').select(['store_id','order_id','purpose']).where('paypal_capture_id','=',input.captureId).executeTakeFirst();
  if (!transaction || transaction.purpose !== 'store_order' || !transaction.store_id || !transaction.order_id) return { ok:false as const, error:'payment_order_not_found' };
  await db.updateTable('orders').set({ dispute_provider:'paypal',dispute_id:input.disputeId,dispute_status:input.status,dispute_amount_cents:sql`${input.amountCents}` })
    .where('id','=',transaction.order_id).where('store_id','=',transaction.store_id).execute();
  return { ok:true as const,storeId:transaction.store_id };
}
