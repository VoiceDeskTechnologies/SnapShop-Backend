import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import Stripe from 'stripe';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { getPayPalConfig, payPalRequest } from '../paypal.js';
import { completePlatformPayPalPurchase } from '../payments/plan-checkout.js';
import { recordPayPalDispute, recordPayPalRefund, recordStripeDispute, recordStripeRefund, settlePayPalOrder, settleStripePayment } from '../payments/settlement.js';

type Provider = 'stripe' | 'paypal';
const idSchema = z.string().min(1).max(255);

async function claimEvent(db: Db, provider: Provider, eventId: string, eventType: string) {
  const inserted = await db.insertInto('payment_provider_events').values({ provider, event_id: eventId, event_type: eventType, status: 'processing', processing_error: null, processed_at: null })
    .onConflict((oc) => oc.columns(['provider','event_id']).doNothing()).returning('id').executeTakeFirst();
  if (inserted) return { claimed: true as const, id: inserted.id };
  const existing = await db.selectFrom('payment_provider_events').select(['id','status','received_at']).where('provider','=',provider).where('event_id','=',eventId).executeTakeFirst();
  if (!existing) throw new Error('webhook_claim_missing');
  if (existing.status === 'processed') return { claimed: false as const, duplicate: true as const };
  const stale = existing.status === 'processing' && Date.now() - new Date(existing.received_at).getTime() > 5 * 60_000;
  if (existing.status === 'failed' || stale) {
    const reclaimed = await db.updateTable('payment_provider_events').set({ status:'processing', processing_error:null, received_at:new Date(), updated_at:new Date() })
      .where('id','=',existing.id).where('status','=',existing.status).returning('id').executeTakeFirst();
    if (reclaimed) return { claimed:true as const, id:reclaimed.id };
  }
  return { claimed:false as const, duplicate:false as const };
}

async function finishEvent(db: Db, id: string, status: 'processed' | 'failed', error?: string, storeId?:string) {
  await db.updateTable('payment_provider_events').set({ status, processing_error: error?.slice(0,500) ?? null, ...(storeId?{store_id:storeId}:{}), processed_at: status === 'processed' ? new Date() : null, updated_at:new Date() }).where('id','=',id).execute();
}

export const paymentWebhookRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  async function handleStripeWebhook(req: FastifyRequest, reply: FastifyReply, connected: boolean) {
    const connectSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET?.trim();
    const secret = connected ? connectSecret : process.env.STRIPE_WEBHOOK_SECRET?.trim();
    const signature = req.headers['stripe-signature'];
    if (!secret) return reply.code(503).send({ error:'stripe_webhook_not_configured' });
    if (typeof signature !== 'string' || !signature.trim()) return reply.code(400).send({ error:'missing_signature_headers' });
    const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
    if (!stripe || !req.rawBody) return reply.code(503).send({ error:'stripe_webhook_not_configured' });
    let event: Stripe.Event;
    try { event = stripe.webhooks.constructEvent(req.rawBody, signature, secret); }
    catch (error) { req.log.warn({ err:error },'Stripe webhook signature rejected'); return reply.code(400).send({ error:'invalid_signature' }); }
    const subscriptionEvent = event.type.startsWith('customer.subscription.');
    if (event.account ? subscriptionEvent || (!connected && !!connectSecret) : connected || !subscriptionEvent) {
      return { received: true, ignored: true };
    }
    const claim = await claimEvent(db,'stripe',idSchema.parse(event.id),event.type);
    if (!claim.claimed) return claim.duplicate ? reply.code(200).send({ received:true, duplicate:true }) : reply.code(503).send({ error:'event_processing' });
    let merchantStoreId:string|undefined;
    try {
      if (subscriptionEvent) {
        const subscription = event.data.object as Stripe.Subscription;
        const storeId = subscription.metadata.store_id;
        const planId = subscription.metadata.plan_id;
        const interval = subscription.metadata.billing_interval === 'annual' ? 'annual' : 'monthly';
        if (!storeId || !planId) throw new Error('subscription_metadata_missing');
        const state: 'active'|'trialing'|'past_due'|'paused'|'canceled' = subscription.status === 'active' ? 'active'
          : subscription.status === 'trialing' ? 'trialing'
          : subscription.status === 'past_due' || subscription.status === 'unpaid' || subscription.status === 'incomplete' ? 'past_due'
          : subscription.status === 'paused' ? 'paused' : 'canceled';
        const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
        const currentPeriodEnd = subscription.items.data[0]?.current_period_end
          ?? (subscription as Stripe.Subscription & { current_period_end?: number }).current_period_end;
        const periodEnd = typeof currentPeriodEnd === 'number' ? new Date(currentPeriodEnd * 1000) : null;
        await db.insertInto('platform_subscriptions').values({ store_id:storeId,plan_id:planId,status:state,billing_interval:interval,current_period_end:periodEnd,stripe_customer_id:customerId,stripe_subscription_id:subscription.id,cancel_at_period_end:subscription.cancel_at_period_end,payment_provider:'stripe',updated_by:null })
          .onConflict((oc)=>oc.column('store_id').doUpdateSet({ plan_id:planId,status:state,billing_interval:interval,current_period_end:periodEnd,stripe_customer_id:customerId,stripe_subscription_id:subscription.id,cancel_at_period_end:subscription.cancel_at_period_end,payment_provider:'stripe',updated_at:new Date(),updated_by:null })).execute();
      } else if (event.type === 'payment_intent.succeeded') {
        const intent = event.data.object as Stripe.PaymentIntent;
        if (!event.account) throw new Error('connected_account_missing');
        const settled = await settleStripePayment(db,{ paymentIntentId:intent.id, connectedAccountId:event.account, amountReceived:intent.amount_received, currency:intent.currency });
        if (!settled.ok) throw new Error(settled.error);
        merchantStoreId=settled.storeId;
      } else if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
        const intent = event.data.object as Stripe.PaymentIntent;
        if (!event.account) throw new Error('connected_account_missing');
        const payment = await db.selectFrom('stripe_store_payments as p')
          .innerJoin('store_stripe_accounts as a', 'a.store_id', 'p.store_id')
          .select(['p.id','p.order_id','p.store_id']).where('p.payment_intent_id','=',intent.id)
          .where('a.account_id','=',event.account).executeTakeFirst();
        if (!payment) throw new Error('payment_not_found');
        merchantStoreId = payment.store_id;
        // A declined attempt can be retried on the same intent. Only cancellation is terminal.
        if (event.type === 'payment_intent.canceled') await db.transaction().execute(async (trx) => {
          const changed = await trx.updateTable('stripe_store_payments').set({ status:'failed', updated_at:new Date() })
            .where('id','=',payment.id).where('store_id','=',payment.store_id)
            .where('status','in',['created','failed']).returning('id').executeTakeFirst();
          if (!changed) return;
          await trx.updateTable('orders').set({ payment_status:'voided',status:'cancelled' }).where('id','=',payment.order_id).where('store_id','=',payment.store_id).where('payment_status','=','pending').execute();
        });
      } else if (['charge.refunded', 'refund.updated', 'refund.failed'].includes(event.type)) {
        const charge = event.data.object as Stripe.Charge | Stripe.Refund;
        const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
        if (!event.account || !paymentIntentId) throw new Error('refund_payment_reference_missing');
        let refundedAmountCents = 0;
        const resolvedIds: string[] = [];
        for await (const refund of stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 }, { stripeAccount: event.account })) {
          if (refund.status === 'succeeded') refundedAmountCents += refund.amount;
          if (['succeeded', 'failed', 'canceled'].includes(refund.status ?? '')) resolvedIds.push(refund.id);
        }
        const result = await recordStripeRefund(db,{ paymentIntentId,connectedAccountId:event.account,refundedAmountCents,resolvedIds });
        if (!result.ok) throw new Error(result.error);
        merchantStoreId=result.storeId;
      } else if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
        const dispute = event.data.object as Stripe.Dispute;
        const paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id;
        if (!event.account || !paymentIntentId) throw new Error('dispute_payment_reference_missing');
        const status = dispute.status === 'needs_response' || dispute.status === 'warning_needs_response' ? 'needs_response'
          : dispute.status === 'under_review' ? 'under_review' : dispute.status === 'won' ? 'won' : dispute.status === 'lost' ? 'lost' : 'closed';
        const result = await recordStripeDispute(db,{ paymentIntentId,connectedAccountId:event.account,disputeId:dispute.id,status,amountCents:dispute.amount });
        if (!result.ok) throw new Error(result.error);
        merchantStoreId=result.storeId;
      }
      await finishEvent(db,claim.id,'processed',undefined,merchantStoreId);
      return { received:true };
    } catch (error) {
      await finishEvent(db,claim.id,'failed',error instanceof Error ? error.message : 'processing_failed',merchantStoreId);
      req.log.error({ err:error, storeId:merchantStoreId, providerEventId:event.id, providerEventType:event.type },'Stripe webhook processing failed');
      return reply.code(500).send({ error:'webhook_processing_failed' });
    }
  }

  app.post('/webhooks/stripe', (req, reply) => handleStripeWebhook(req, reply, false));
  app.post('/webhooks/stripe/connect', (req, reply) => handleStripeWebhook(req, reply, true));

  app.post('/webhooks/paypal', async (req, reply) => {
    const config = getPayPalConfig();
    const webhookId = process.env.PAYPAL_WEBHOOK_ID?.trim();
    if (!config || !webhookId || !req.rawBody) return reply.code(503).send({ error:'paypal_webhook_not_configured' });
    const event = z.object({ id:idSchema, event_type:z.string().min(1).max(120), resource:z.record(z.string(),z.unknown()).default({}) }).passthrough().safeParse(req.body);
    if (!event.success) return reply.code(400).send({ error:'invalid_webhook_body' });
    const h = req.headers;
    const verification = {
      auth_algo:h['paypal-auth-algo'], cert_url:h['paypal-cert-url'], transmission_id:h['paypal-transmission-id'],
      transmission_sig:h['paypal-transmission-sig'], transmission_time:h['paypal-transmission-time'], webhook_id:webhookId,
      webhook_event:req.body,
    };
    if (Object.entries(verification).some(([key,value]) => key !== 'webhook_event' && (typeof value !== 'string' || !value.trim()))) {
      return reply.code(400).send({ error:'missing_signature_headers' });
    }
    try {
      const result = await payPalRequest<{ verification_status?:string }>(config,'/v1/notifications/verify-webhook-signature',{ method:'POST', body:verification });
      if (result.verification_status !== 'SUCCESS') return reply.code(400).send({ error:'invalid_signature' });
    } catch (error) {
      req.log.error({ err:error, providerEventId:event.data.id },'PayPal webhook signature verification failed');
      return reply.code(503).send({ error:'signature_verification_unavailable' });
    }
    const claim = await claimEvent(db,'paypal',event.data.id,event.data.event_type);
    if (!claim.claimed) return claim.duplicate ? reply.code(200).send({ received:true, duplicate:true }) : reply.code(503).send({ error:'event_processing' });
    let merchantStoreId:string|undefined;
    try {
      if (event.data.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
        const resource = event.data.resource;
        if (resource.status !== 'COMPLETED') throw new Error('capture_not_completed');
        const related = resource.supplementary_data && typeof resource.supplementary_data === 'object' ? resource.supplementary_data as Record<string,unknown> : {};
        const ids = related.related_ids && typeof related.related_ids === 'object' ? related.related_ids as Record<string,unknown> : {};
        const amount = resource.amount && typeof resource.amount === 'object' ? resource.amount as Record<string,unknown> : {};
        const captureId = typeof resource.id === 'string' ? resource.id : '';
        const orderId = typeof ids.order_id === 'string' ? ids.order_id : '';
        const currency = typeof amount.currency_code === 'string' ? amount.currency_code : '';
        const amountCents = typeof amount.value === 'string' ? Math.round(Number(amount.value) * 100) : NaN;
        if (!captureId || !orderId || !currency || !Number.isSafeInteger(amountCents)) throw new Error('capture_details_missing');
        const payee = resource.payee && typeof resource.payee === 'object' ? resource.payee as Record<string,unknown> : {};
        const transaction = await db.selectFrom('paypal_transactions').select(['purpose','store_id','paypal_merchant_id'])
          .where('paypal_order_id','=',orderId).executeTakeFirst();
        if (transaction?.purpose === 'plan_purchase' || transaction?.purpose === 'theme_purchase') {
          const completed = await completePlatformPayPalPurchase(db, { orderId, captureId, amountCents, currency });
          if (!completed) throw new Error('platform_purchase_could_not_be_applied');
          merchantStoreId = transaction.store_id ?? undefined;
        } else {
          if (typeof payee.merchant_id === 'string' && transaction?.paypal_merchant_id !== payee.merchant_id) throw new Error('merchant_account_mismatch');
          const settled = await settlePayPalOrder(db, { paypalOrderId:orderId, captureId, amountCents, currency });
          if (!settled.ok) throw new Error(settled.error);
          merchantStoreId = settled.storeId;
        }
      } else if (event.data.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
        const resource = event.data.resource;
        if (resource.status !== 'COMPLETED') throw new Error('refund_not_completed');
        const related = resource.supplementary_data && typeof resource.supplementary_data === 'object' ? resource.supplementary_data as Record<string,unknown> : {};
        const ids = related.related_ids && typeof related.related_ids === 'object' ? related.related_ids as Record<string,unknown> : {};
        const amount = resource.amount && typeof resource.amount === 'object' ? resource.amount as Record<string,unknown> : {};
        const captureId = typeof ids.capture_id === 'string' ? ids.capture_id : '';
        const refundId = typeof resource.id === 'string' ? resource.id : '';
        const currency = typeof amount.currency_code === 'string' ? amount.currency_code : '';
        const amountCents = typeof amount.value === 'string' ? Math.round(Number(amount.value) * 100) : NaN;
        if (!captureId || !refundId || !currency || !Number.isSafeInteger(amountCents)) throw new Error('refund_details_missing');
        const result = await recordPayPalRefund(db,{ captureId,refundId,refundedAmountCents:amountCents,currency });
        if (!result.ok) throw new Error(result.error);
        merchantStoreId=result.storeId;
      } else if (event.data.event_type.startsWith('CUSTOMER.DISPUTE.')) {
        const resource = event.data.resource;
        const disputed = Array.isArray(resource.disputed_transactions) ? resource.disputed_transactions[0] as Record<string,unknown> | undefined : undefined;
        const captureId = typeof disputed?.seller_transaction_id === 'string' ? disputed.seller_transaction_id : '';
        const disputeId = typeof resource.dispute_id === 'string' ? resource.dispute_id : typeof resource.id === 'string' ? resource.id : '';
        const disputeAmount = resource.dispute_amount && typeof resource.dispute_amount === 'object' ? resource.dispute_amount as Record<string,unknown> : {};
        const amountCents = typeof disputeAmount.value === 'string' ? Math.round(Number(disputeAmount.value) * 100) : 0;
        const rawStatus = typeof resource.status === 'string' ? resource.status.toUpperCase() : '';
        const outcome = resource.dispute_outcome && typeof resource.dispute_outcome === 'object' ? resource.dispute_outcome as Record<string,unknown> : {};
        const outcomeCode = typeof outcome.outcome_code === 'string' ? outcome.outcome_code : '';
        const status = outcomeCode.includes('BUYER_WON') ? 'lost' : outcomeCode.includes('SELLER_WON') ? 'won'
          : rawStatus === 'UNDER_REVIEW' ? 'under_review' : rawStatus === 'RESOLVED' ? 'closed' : 'needs_response';
        if (!captureId || !disputeId) throw new Error('dispute_details_missing');
        const result = await recordPayPalDispute(db,{ captureId,disputeId,status,amountCents });
        if (!result.ok) throw new Error(result.error);
        merchantStoreId=result.storeId;
      }
      await finishEvent(db,claim.id,'processed',undefined,merchantStoreId);
      return { received:true };
    } catch (error) {
      await finishEvent(db,claim.id,'failed',error instanceof Error ? error.message : 'processing_failed',merchantStoreId);
      req.log.error({ err:error, storeId:merchantStoreId, providerEventId:event.data.id, providerEventType:event.data.event_type },'PayPal webhook processing failed');
      return reply.code(500).send({ error:'webhook_processing_failed' });
    }
  });
};
