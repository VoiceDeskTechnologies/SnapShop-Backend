import Stripe from 'stripe';
import { expect, it, vi } from 'vitest';
import { createTestDb } from './helpers.js';

it('verifies signed Stripe deliveries and requires a successful PayPal verification before settling', async () => {
  const secret = 'whsec_local_fixture';
  const stripe = new Stripe('sk_test_local_fixture');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local_fixture');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);
  vi.stubEnv('PAYPAL_ENV', 'sandbox');
  vi.stubEnv('PAYPAL_CLIENT_ID', 'local-fixture');
  vi.stubEnv('PAYPAL_CLIENT_SECRET', 'local-fixture');
  vi.stubEnv('PAYPAL_WEBHOOK_ID', 'wh_fixture');
  const t = await createTestDb();
  try {
    const headers = { authorization: 'Bearer ' + await t.addUser('merchant@example.test') };
    const store = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Event shop' } })).json().id;
    const order = (number: number) => t.db.insertInto('orders').values({ store_id: store, order_number: number, customer_id: null,
      email: null, currency: 'USD', subtotal_cents: 1000, total_cents: 1000, discount_cents: 0, shipping_cents: 0,
      tax_cents: 0, status: 'open', payment_status: 'pending', fulfilment_status: 'unfulfilled' }).returning('id').executeTakeFirstOrThrow();
    const state = (id: string) => t.db.selectFrom('orders').select(['status','payment_status','payment_method','paid_at'])
      .where('id','=',id).executeTakeFirstOrThrow();
    const first = await order(1001);
    const second = await order(1002);
    await t.db.insertInto('store_stripe_accounts').values({ store_id: store, account_id: 'acct_shop' }).execute();
    for (const [intent, id] of [['pi_one', first.id], ['pi_two', second.id]] as const) {
      await t.db.insertInto('stripe_store_payments').values({ store_id: store, order_id: id, amount_cents: 1000,
        currency: 'USD', status: 'created', payment_intent_id: intent }).execute();
    }
    function deliver(id: string, type: string, intent = 'pi_one', account = 'acct_shop', amount = 1000, signingSecret = secret) {
      const payload = JSON.stringify({ id, object: 'event', account, type: 'payment_intent.' + type,
        data: { object: { id: intent, amount_received: amount, currency: 'usd' } } }, null, 2);
      const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
      return t.app.inject({ method: 'POST', url: '/webhooks/stripe', headers: {
        'content-type': 'application/json', 'stripe-signature': signature,
      }, payload });
    }
    expect((await deliver('evt_invalid','succeeded','pi_one','acct_shop',1000,'whsec_other')).statusCode).toBe(400);
    expect(await t.db.selectFrom('payment_provider_events').select('id').execute()).toHaveLength(0);
    expect((await deliver('evt_wrong','canceled','pi_one','acct_other')).statusCode).toBe(500);
    expect((await deliver('evt_decline','payment_failed')).statusCode).toBe(200);
    expect((await deliver('evt_amount','succeeded','pi_one','acct_shop',999)).statusCode).toBe(500);
    expect(await state(first.id)).toMatchObject({ status: 'open', payment_status: 'pending', paid_at: null });
    const success = await deliver('evt_paid','succeeded');
    expect(success.statusCode, success.body).toBe(200);
    const paid = await state(first.id);
    expect(paid).toMatchObject({ status: 'open', payment_status: 'paid', payment_method: 'stripe' });
    expect((await deliver('evt_paid','succeeded')).json().duplicate).toBe(true);
    await deliver('evt_late','canceled');
    expect(await state(first.id)).toEqual(paid);
    expect((await deliver('evt_cancel','canceled','pi_two')).statusCode).toBe(200);
    expect((await deliver('evt_conflict','succeeded','pi_two')).statusCode).toBe(500);
    expect(await state(second.id)).toMatchObject({ status: 'cancelled', payment_status: 'voided' });

    const connectSecret = 'whsec_connect_fixture';
    vi.stubEnv('STRIPE_CONNECT_WEBHOOK_SECRET', connectSecret);
    const fourth = await order(1004);
    await t.db.insertInto('stripe_store_payments').values({
      store_id: store, order_id: fourth.id, amount_cents: 1000, currency: 'USD', status: 'created', payment_intent_id: 'pi_connect',
    }).execute();
    const connectEvent = {
      id: 'evt_connect_paid', object: 'event', account: 'acct_shop', type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_connect', amount_received: 1000, currency: 'usd' } },
    };
    function deliverSigned(url: string, event: object, signingSecret: string) {
      const payload = JSON.stringify(event);
      const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
      return t.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'stripe-signature': signature }, payload });
    }
    expect((await deliverSigned('/webhooks/stripe/connect', connectEvent, secret)).statusCode).toBe(400);
    expect((await deliverSigned('/webhooks/stripe', connectEvent, secret)).json()).toMatchObject({ ignored: true });
    expect((await state(fourth.id)).payment_status).toBe('pending');
    expect((await deliverSigned('/webhooks/stripe/connect', connectEvent, connectSecret)).statusCode).toBe(200);
    expect((await state(fourth.id)).payment_status).toBe('paid');

    const plan = await t.db.selectFrom('platform_subscription_plans').select('id').where('slug', '=', 'launch').executeTakeFirstOrThrow();
    const subscriptionEvent = {
      id: 'evt_subscription_active', object: 'event', type: 'customer.subscription.created',
      data: { object: { id: 'sub_fixture', status: 'active', customer: 'cus_fixture',
        metadata: { store_id: store, plan_id: plan.id, billing_interval: 'monthly' },
        items: { data: [{ current_period_end: 1893456000 }] }, cancel_at_period_end: false } },
    };
    expect((await deliverSigned('/webhooks/stripe/connect', subscriptionEvent, connectSecret)).json()).toMatchObject({ ignored: true });
    const subscription = await deliverSigned('/webhooks/stripe', subscriptionEvent, secret);
    expect(subscription.statusCode, subscription.body).toBe(200);
    expect(await t.db.selectFrom('platform_subscriptions').select(['status', 'stripe_subscription_id', 'plan_id'])
      .where('store_id', '=', store).executeTakeFirst()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_fixture', plan_id: plan.id });

    await t.db.updateTable('platform_subscriptions').set({ status: 'canceled' }).where('store_id', '=', store).execute();
    await t.db.insertInto('platform_settings').values({ setting_key: 'billing.plan_stripe_enabled', value: JSON.parse('true'), updated_by: null }).execute();
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', '');
    const restart = await t.app.inject({ method: 'POST', url: '/v1/stores/' + store + '/billing/stripe/checkout', headers,
      payload: { planId: plan.id, interval: 'monthly' } });
    expect(restart.statusCode, restart.body).toBe(503);
    expect(restart.json()).toMatchObject({ error: 'stripe_billing_webhook_not_configured' });
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);

    const third = await order(1003);
    await t.db.insertInto('paypal_transactions').values({ store_id: store, order_id: third.id, purpose: 'store_order',
      theme_id: null, plan_id: null, buyer_user_id: null, paypal_merchant_id: 'merchant_shop', paypal_capture_id: null,
      amount_cents: 1000, currency: 'USD', status: 'created', paypal_order_id: 'order_fixture' }).execute();
    let verification = 'FAILURE';
    const verify = vi.fn(async (url: string, init: RequestInit) => {
      if (url === 'https://api-m.sandbox.paypal.com/v1/oauth2/token') return Response.json({ access_token: 'local', expires_in: 120 });
      expect(url).toBe('https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature');
      expect(JSON.parse(String(init.body))).toMatchObject({ webhook_id: 'wh_fixture', transmission_id: 'tx' });
      return Response.json({ verification_status: verification });
    });
    vi.stubGlobal('fetch', verify);
    const paypal = (id: string, merchant = 'merchant_shop', status = 'COMPLETED') => t.app.inject({
      method: 'POST', url: '/webhooks/paypal',
      headers: { 'paypal-auth-algo': 'fixture', 'paypal-cert-url': 'https://example.test/cert', 'paypal-transmission-id': 'tx',
        'paypal-transmission-sig': 'fixture', 'paypal-transmission-time': '2026-01-01T00:00:00Z' },
      payload: { id, event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: {
        id: 'capture_test', status, payee: { merchant_id: merchant }, amount: { currency_code: 'USD', value: '10.00' },
        supplementary_data: { related_ids: { order_id: 'order_fixture' } },
      } },
    });
    expect((await paypal('pp_paid')).statusCode).toBe(400);
    verification = 'SUCCESS';
    expect((await paypal('pp_wrong','other')).statusCode).toBe(500);
    expect((await paypal('pp_pending','merchant_shop','PENDING')).statusCode).toBe(500);
    expect((await state(third.id)).payment_status).toBe('pending');
    const captured = await paypal('pp_paid');
    expect(captured.statusCode, captured.body).toBe(200);
    expect((await paypal('pp_paid')).json().duplicate).toBe(true);
    expect(await state(third.id)).toMatchObject({ payment_status: 'paid', payment_method: 'paypal' });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);


it('controls plan payment providers and applies a PayPal prepaid purchase only once', async () => {
  vi.stubEnv('PAYPAL_ENV', 'sandbox');
  vi.stubEnv('PAYPAL_CLIENT_ID', 'plan-merchant');
  vi.stubEnv('PAYPAL_CLIENT_SECRET', 'test-only');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_fixture');
  const t = await createTestDb();
  try {
    const owner = await t.addUser('plan-owner@example.test');
    const admin = await t.addUser('plan-admin@example.test');
    const headers = { authorization: 'Bearer ' + owner };
    const adminHeaders = { authorization: 'Bearer ' + admin };
    await t.client.query("insert into platform_admins(user_id,email,role) values ($1,$2,'SUPER_ADMIN')", [admin, 'plan-admin@example.test']);
    const store = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Plan shop' } })).json().id;
    const billingUrl = '/v1/stores/' + store + '/billing';
    const plan = await t.db.selectFrom('platform_subscription_plans').select(['id', 'currency', 'monthly_price_cents'])
      .where('slug', '=', 'launch').executeTakeFirstOrThrow();
    const options = () => t.app.inject({ method: 'GET', url: billingUrl + '/plan-checkout-options', headers }).then(response => response.json());
    const save = (values: Record<string, unknown>, auth = adminHeaders) =>
      t.app.inject({ method: 'PUT', url: '/v1/platform/settings', headers: auth, payload: { values } });
    expect(await options()).toMatchObject({ paypal: true, stripe: false });
    expect((await save({ 'billing.plan_paypal_enabled': false }, headers)).statusCode).toBe(403);
    expect((await save({ 'billing.plan_paypal_enabled': 'false' })).statusCode).toBe(400);
    const purchase = { purpose: 'plan_purchase', itemId: plan.id, billingInterval: 'monthly' };
    const openPayPal = (billing?: Record<string, string>) => t.app.inject({
      method: 'POST', url: billingUrl + '/paypal/orders', headers, payload: { ...purchase, billing },
    });
    expect((await openPayPal()).json().error).toBe('billing_details_required');
    expect((await save({ 'billing.plan_paypal_enabled': false, 'billing.plan_stripe_enabled': true })).statusCode).toBe(200);
    expect(await options()).toMatchObject({ paypal: false, stripe: true });
    expect((await openPayPal()).json().error).toBe('plan_provider_disabled');
    expect((await save({ 'billing.plan_paypal_enabled': true, 'billing.plan_stripe_enabled': false })).statusCode).toBe(200);

    const billing = { firstName: 'Casey', lastName: 'Lane', email: 'billing@example.test', address1: '123 Test Street', city: 'Kingston', country: 'JM' };
    const amount = { currency_code: plan.currency.trim(), value: (Number(plan.monthly_price_cents) / 100).toFixed(2) };
    const paypal = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/oauth2/token')) return Response.json({ access_token: 'test-token' });
      if (url.endsWith('/v2/checkout/orders')) return Response.json({ id: 'plan-fixture-order' });
      if (url.endsWith('/v2/checkout/orders/plan-fixture-order/capture')) return Response.json({
        status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'plan-fixture-capture', status: 'COMPLETED', amount }] } }],
      });
      throw Error('Unexpected PayPal request: ' + url);
    });
    vi.stubGlobal('fetch', paypal);
    const order = await openPayPal(billing);
    expect(order.statusCode, order.body).toBe(201);
    expect(await t.db.selectFrom('paypal_transactions').select('metadata').where('paypal_order_id', '=', 'plan-fixture-order').executeTakeFirst()).toMatchObject({ metadata: { billing } });
    expect((await save({ 'billing.plan_paypal_enabled': false })).statusCode).toBe(200);
    const capture = () => t.app.inject({ method: 'POST', url: billingUrl + '/paypal/orders/plan-fixture-order/capture', headers });
    const first = await capture();
    expect(first.statusCode, first.body).toBe(200);
    const subscription = () => t.db.selectFrom('platform_subscriptions').select(['status', 'payment_provider', 'current_period_end']).where('store_id', '=', store).executeTakeFirst();
    const activated = await subscription();
    expect(activated).toMatchObject({ status: 'active', payment_provider: 'paypal' });
    expect((await capture()).statusCode).toBe(200);
    expect(await subscription()).toEqual(activated);
    expect(paypal.mock.calls.filter(([url]) => url.endsWith('/capture'))).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);
