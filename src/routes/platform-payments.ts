import type { FastifyPluginAsync } from 'fastify';
import Stripe from 'stripe';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { getPayPalConfig, payPalAccessToken, payPalRequest, payPalRequestId } from '../paypal.js';
import { requireStore } from '../tenant.js';

function amount(cents: number) { return (cents / 100).toFixed(2); }

export const platformPaymentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.post('/stores/:storeId/billing/stripe/checkout', { preHandler: requireStore(db, 'billing:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { planId, interval } = z.object({ planId:z.string().uuid(), interval:z.enum(['monthly','annual']) }).parse(req.body);
    const key = process.env.STRIPE_SECRET_KEY?.trim();
    if (!key) return reply.code(503).send({ error:'stripe_not_configured' });
    if (!process.env.STRIPE_WEBHOOK_SECRET?.trim()) return reply.code(503).send({ error:'stripe_billing_webhook_not_configured' });
    const plan = await db.selectFrom('platform_subscription_plans').select(['id','name','monthly_price_cents','annual_price_cents','currency','active']).where('id','=',planId).where('active','=',true).executeTakeFirst();
    if (!plan) return reply.code(404).send({ error:'plan_unavailable' });
    const cents = interval === 'annual' ? plan.annual_price_cents : plan.monthly_price_cents;
    if (!Number.isSafeInteger(cents) || cents <= 0) return reply.code(400).send({ error:'invalid_plan_amount' });
    const base = (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/,'');
    const stripe = new Stripe(key);
    try {
      const session = await stripe.checkout.sessions.create({ mode:'subscription', line_items:[{ quantity:1, price_data:{ currency:plan.currency.trim().toLowerCase(), unit_amount:cents, recurring:{ interval:interval==='annual'?'year':'month' }, product_data:{ name:`KwikPages ${plan.name} plan` } } }],
        client_reference_id:tenant.storeId, metadata:{ store_id:tenant.storeId,plan_id:plan.id,billing_interval:interval }, subscription_data:{ metadata:{ store_id:tenant.storeId,plan_id:plan.id,billing_interval:interval } },
        success_url:`${base}/billing-plan?billing=success&session_id={CHECKOUT_SESSION_ID}`, cancel_url:`${base}/billing-plan?billing=cancelled` });
      if (!session.url) return reply.code(502).send({ error:'stripe_checkout_url_missing' });
      return { url:session.url };
    } catch (error) { req.log.error({ err:error,storeId:tenant.storeId },'Platform Stripe subscription checkout could not start'); return reply.code(502).send({ error:'stripe_subscription_checkout_failed' }); }
  });

  app.patch('/stores/:storeId/billing/stripe/subscription', { preHandler: requireStore(db, 'billing:manage') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { cancelAtPeriodEnd } = z.object({ cancelAtPeriodEnd:z.boolean() }).parse(req.body);
    const current = await db.selectFrom('platform_subscriptions').select(['stripe_subscription_id','payment_provider','status']).where('store_id','=',tenant.storeId).executeTakeFirst();
    if (!current || current.payment_provider !== 'stripe' || !current.stripe_subscription_id) return reply.code(409).send({ error:'stripe_subscription_missing' });
    if (current.status === 'canceled') return reply.code(409).send({ error:'subscription_canceled' });
    const key = process.env.STRIPE_SECRET_KEY?.trim();
    if (!key) return reply.code(503).send({ error:'stripe_not_configured' });
    try {
      const stripe = new Stripe(key);
      const result = await stripe.subscriptions.update(current.stripe_subscription_id,{ cancel_at_period_end:cancelAtPeriodEnd });
      return { ok:true,cancelAtPeriodEnd:result.cancel_at_period_end };
    } catch (error) { req.log.error({ err:error,storeId:tenant.storeId },'Stripe subscription change failed'); return reply.code(502).send({ error:'subscription_update_failed' }); }
  });

  app.get('/stores/:storeId/billing/stripe/invoices', { preHandler: requireStore(db, 'billing:manage') }, async (req, reply) => {
    const { storeId } = req.tenant!;
    const subscription = await db.selectFrom('platform_subscriptions')
      .select(['stripe_subscription_id', 'stripe_customer_id', 'current_period_end'])
      .where('store_id', '=', storeId).where('payment_provider', '=', 'stripe').executeTakeFirst();
    if (!subscription?.stripe_subscription_id) return { connected: false, invoices: [], currentPeriodEnd: null };
    const key = process.env.STRIPE_SECRET_KEY?.trim();
    if (!key) return reply.code(503).send({ error: 'stripe_not_configured' });
    try {
      const stripe = new Stripe(key);
      const result = await stripe.invoices.list({ subscription: subscription.stripe_subscription_id, limit: 50 });
      return {
        connected: true, hasMore: result.has_more, currentPeriodEnd: subscription.current_period_end,
        portalAvailable: Boolean(subscription.stripe_customer_id),
        invoices: result.data.map(invoice => ({
          id: invoice.id, number: invoice.number, date: new Date(invoice.created * 1000).toISOString(),
          currency: invoice.currency, total: invoice.total, status: invoice.status, pdf: invoice.invoice_pdf,
        })),
      };
    } catch (err) {
      req.log.warn({ err, storeId }, 'Could not list Stripe billing invoices');
      return reply.code(502).send({ error: 'stripe_invoices_unavailable' });
    }
  });

  app.post('/stores/:storeId/billing/stripe/portal', { preHandler: requireStore(db, 'billing:manage') }, async (req, reply) => {
    const { storeId } = req.tenant!;
    const subscription = await db.selectFrom('platform_subscriptions').select('stripe_customer_id')
      .where('store_id', '=', storeId).where('payment_provider', '=', 'stripe').executeTakeFirst();
    if (!subscription?.stripe_customer_id) return reply.code(409).send({ error: 'stripe_customer_missing' });
    const key = process.env.STRIPE_SECRET_KEY?.trim();
    if (!key) return reply.code(503).send({ error: 'stripe_not_configured' });
    const webOrigin = (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
    try {
      const stripe = new Stripe(key);
      const session = await stripe.billingPortal.sessions.create({ customer: subscription.stripe_customer_id, return_url: webOrigin + '/settings/billing', flow_data: { type: 'payment_method_update' } });
      return { url: session.url };
    } catch (err) {
      req.log.warn({ err, storeId }, 'Could not open Stripe billing portal');
      return reply.code(502).send({ error: 'stripe_portal_unavailable' });
    }
  });

  app.get('/billing/plans', async () => {
    const plans = await db.selectFrom('platform_subscription_plans').select(['id','slug','name','monthly_price_cents','annual_price_cents','currency','features']).where('active','=',true).where('slug','!=','enterprise').orderBy('monthly_price_cents').execute();
    return { plans: plans.map((plan) => ({ ...plan, monthly_price_cents: Number(plan.monthly_price_cents), annual_price_cents: Number(plan.annual_price_cents), features: Array.isArray(plan.features) ? plan.features : [] })) };
  });

  app.get('/stores/:storeId/billing/paypal/config', { preHandler: requireStore(db) }, async (req, reply) => {
    const config = getPayPalConfig();
    if (!config) return reply.code(503).send({ error: 'paypal_not_configured' });
    let clientToken: string;
    try { clientToken = await payPalAccessToken(config, true); }
    catch (error) { req.log.error({ err: error }, 'PayPal platform browser token failed'); return reply.code(503).send({ error: 'paypal_not_configured' }); }
    return { clientId: config.clientId, sdkUrl: config.sdkBase, clientToken };
  });

  app.post('/stores/:storeId/billing/paypal/orders', { preHandler: requireStore(db) }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ purpose: z.enum(['theme_purchase','plan_purchase']), itemId: z.string().uuid(), billingInterval: z.enum(['monthly','annual']).optional() }).parse(req.body);
    if (body.purpose === 'theme_purchase' && !tenant.permissions.has('themes:manage')) return reply.code(403).send({ error: 'forbidden' });
    if (body.purpose === 'plan_purchase' && !tenant.permissions.has('billing:manage')) return reply.code(403).send({ error: 'forbidden' });
    const config = getPayPalConfig();
    if (!config) return reply.code(503).send({ error: 'paypal_not_configured' });
    const store = await db.selectFrom('stores').select('name').where('id','=',tenant.storeId).executeTakeFirstOrThrow();
    let title: string; let cents: number; let currency: string; let themeId: string | null = null; let planId: string | null = null;
    if (body.purpose === 'theme_purchase') {
      const theme = await db.selectFrom('themes').select(['id','name','price_cents','currency','status']).where('id','=',body.itemId).where('slug','=','fashion-snapshop').where('status','=','published').executeTakeFirst();
      if (!theme) return reply.code(404).send({ error: 'theme_unavailable' });
      if (theme.price_cents <= 0) return reply.code(400).send({ error: 'theme_is_free' });
      const owned = await db.selectFrom('store_theme_purchases').select('theme_id').where('store_id','=',tenant.storeId).where('theme_id','=',theme.id).executeTakeFirst();
      if (owned) return reply.code(409).send({ error: 'theme_already_purchased' });
      title = theme.name; cents = theme.price_cents; currency = theme.currency.trim().toUpperCase(); themeId = theme.id;
    } else {
      if (!body.billingInterval) return reply.code(400).send({ error: 'billing_interval_required' });
      const plan = await db.selectFrom('platform_subscription_plans').select(['id','name','monthly_price_cents','annual_price_cents','currency','active']).where('id','=',body.itemId).where('active','=',true).executeTakeFirst();
      if (!plan) return reply.code(404).send({ error: 'plan_unavailable' });
      title = `${plan.name} (${body.billingInterval})`; cents = body.billingInterval === 'annual' ? plan.annual_price_cents : plan.monthly_price_cents; currency = plan.currency.toUpperCase(); planId = plan.id;
    }
    if (!Number.isSafeInteger(cents) || cents <= 0) return reply.code(400).send({ error: 'invalid_purchase_amount' });
    const transactionId = crypto.randomUUID();
    let provider: { id: string };
    try {
      provider = await payPalRequest(config, '/v2/checkout/orders', { method: 'POST', requestId: payPalRequestId(), body: {
        intent: 'CAPTURE', purchase_units: [{ reference_id: transactionId, custom_id: transactionId, invoice_id: `SS-${transactionId.slice(0,18)}`,
          description: `${title} · ${store.name}`.slice(0,127), amount: { currency_code: currency, value: amount(cents), breakdown: { item_total: { currency_code: currency, value: amount(cents) } } },
          items: [{ name: title.slice(0,127), quantity: '1', unit_amount: { currency_code: currency, value: amount(cents) }, category: 'DIGITAL_GOODS' }] }] } });
    } catch (error) { req.log.error({ err: error }, 'Platform PayPal order creation failed'); return reply.code(502).send({ error: 'paypal_order_creation_failed' }); }
    await db.insertInto('paypal_transactions').values({ purpose: body.purpose, store_id: tenant.storeId, order_id: null, theme_id: themeId, plan_id: planId, buyer_user_id: tenant.userId, paypal_merchant_id: null,
      paypal_order_id: provider.id, currency, amount_cents: cents, status: 'created', metadata: { billingInterval: body.billingInterval ?? null } }).execute();
    return reply.code(201).send({ id: provider.id, transactionId });
  });

  app.post('/stores/:storeId/billing/paypal/orders/:paypalOrderId/capture', { preHandler: requireStore(db) }, async (req, reply) => {
    const tenant = req.tenant!; const { paypalOrderId } = z.object({ paypalOrderId: z.string().min(5).max(100) }).parse(req.params);
    const transaction = await db.selectFrom('paypal_transactions').selectAll().where('paypal_order_id','=',paypalOrderId).where('store_id','=',tenant.storeId).where('buyer_user_id','=',tenant.userId).where('purpose','in',['theme_purchase','plan_purchase']).executeTakeFirst();
    if (!transaction) return reply.code(404).send({ error: 'payment_order_not_found' });
    if (transaction.status === 'captured') return { ok: true, purpose: transaction.purpose };
    const config = getPayPalConfig();
    if (!config) return reply.code(503).send({ error: 'paypal_not_configured' });
    let capture: { status?: string; purchase_units?: { payments?: { captures?: { id: string; status: string; amount: { value: string; currency_code: string } }[] } }[] };
    try { capture = await payPalRequest(config, `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, { method: 'POST', body: {}, requestId: `capture-${transaction.id}` }); }
    catch (error) { req.log.error({ err: error }, 'Platform PayPal capture failed'); return reply.code(502).send({ error: 'paypal_capture_failed' }); }
    const paid = capture.purchase_units?.[0]?.payments?.captures?.[0];
    if (capture.status !== 'COMPLETED' || paid?.status !== 'COMPLETED' || paid.amount.currency_code !== transaction.currency.trim() || Math.round(Number(paid.amount.value) * 100) !== Number(transaction.amount_cents)) return reply.code(402).send({ error: 'payment_not_completed' });
    await db.transaction().execute(async (trx) => {
      await trx.updateTable('paypal_transactions').set({ status: 'captured', paypal_capture_id: paid.id, updated_at: new Date() }).where('id','=',transaction.id).execute();
      if (transaction.purpose === 'theme_purchase' && transaction.theme_id) {
        await trx.insertInto('store_theme_purchases').values({ store_id: tenant.storeId, theme_id: transaction.theme_id, transaction_id: transaction.id }).onConflict((oc) => oc.columns(['store_id','theme_id']).doNothing()).execute();
      }
      if (transaction.purpose === 'plan_purchase' && transaction.plan_id) {
        const interval = (transaction.metadata as { billingInterval?: string } | null)?.billingInterval === 'annual' ? 'annual' : 'monthly';
        const existing = await trx.selectFrom('platform_subscriptions').select(['current_period_end','status']).where('store_id','=',tenant.storeId).executeTakeFirst();
        const now = new Date(); const base = existing?.status !== 'trialing' && existing?.current_period_end && existing.current_period_end > now ? existing.current_period_end : now;
        const end = new Date(base); end.setMonth(end.getMonth() + (interval === 'annual' ? 12 : 1));
        await trx.insertInto('platform_subscriptions').values({ store_id: tenant.storeId, plan_id: transaction.plan_id, status: 'active', billing_interval: interval, current_period_end: end, updated_by: tenant.userId })
          .onConflict((oc) => oc.column('store_id').doUpdateSet({ plan_id: transaction.plan_id!, status: 'active', billing_interval: interval, current_period_end: end, updated_by: tenant.userId, updated_at: now })).execute();
      }
    });
    return { ok: true, purpose: transaction.purpose, captureId: paid.id };
  });
};
