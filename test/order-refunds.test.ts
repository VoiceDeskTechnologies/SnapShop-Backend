import { expect, it, vi } from 'vitest';
import { createTestDb } from './helpers.js';
import { recordPayPalRefund, settlePayPalOrder, settleStripePayment } from '../src/payments/settlement.js';

vi.mock('../src/paypal.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/paypal.js')>(),
  getPayPalConfig: () => ({}),
  payPalRequest: async () => ({ id: 'refund_test', status: 'PENDING' }),
}));

const fixture = vi.hoisted(() => ({ refunds: [] as { id: string; status: string; amount: number }[] }));
vi.mock('stripe', () => ({
  default: class {
    refunds = {
      create: async ({ amount }: { amount: number }) => {
        const refund = { id: crypto.randomUUID(), status: 'pending', amount };
        fixture.refunds.push(refund);
        return refund;
      },
      list: () => fixture.refunds,
    };
    webhooks = { constructEvent: (body: Buffer) => JSON.parse(body.toString()) };
  },
}));

it('only credits successful provider refunds and blocks duplicate submissions while pending', async () => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'test-only');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'test-only');
  const t = await createTestDb();
  try {
    const headers = { authorization: 'Bearer ' + await t.addUser('merchant@example.test') };
    const store = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Refund shop' } })).json().id;
    const order = await t.db.insertInto('orders').values({ store_id: store, order_number: 1001, customer_id: null,
      email: null, currency: 'USD', subtotal_cents: 1200, total_cents: 1200, discount_cents: 0, shipping_cents: 0,
      tax_cents: 0, status: 'open', payment_status: 'pending', fulfilment_status: 'unfulfilled' }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('store_stripe_accounts').values({ store_id: store, account_id: 'acct_fixture' }).execute();
    await t.db.insertInto('stripe_store_payments').values({ store_id: store, order_id: order.id,
      amount_cents: 1200, currency: 'USD', status: 'created', payment_intent_id: 'pi_fixture' }).execute();
    const settled = await settleStripePayment(t.db, { paymentIntentId: 'pi_fixture', connectedAccountId: 'acct_fixture', amountReceived: 1200, currency: 'USD' });
    expect(settled.ok).toBe(true);
    const url = '/v1/stores/' + store + '/orders/' + order.id;
    const reviewUrl = '/v1/stores/' + store + '/orders/payment-review';
    const review = async (query = '') => {
      const res = await t.app.inject({ method: 'GET', headers, url: reviewUrl + query });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      return res.json();
    };
    const outsider = await t.addUser('other@example.test');
    expect((await t.app.inject({ method: 'GET', url: reviewUrl, headers: { authorization: 'Bearer ' + outsider } })).statusCode).toBe(404);
    expect(await review()).toMatchObject({ checked: 1, flagged: 0, totals: [{ provider: 'stripe', net: '1200' }] });
    const detail = async () => (await t.app.inject({ method: 'GET', headers, url })).json().order;
    const submit = (amountCents: number) => t.app.inject({ method: 'POST', url: url + '/refunds', headers, payload: { amountCents } });
    const webhook = async (id: string) => {
      const res = await t.app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { 'stripe-signature': 'fixture' },
        payload: { id, type: 'refund.updated', account: 'acct_fixture', data: { object: { payment_intent: 'pi_fixture' } } } });
      expect(res.statusCode, res.body).toBe(200);
    };
    expect((await submit(400)).json().status).toBe('pending');
    expect(await review()).toMatchObject({ checked: 1, flagged: 1, totals: [], items: [{ issues: ['pending_refund'] }] });
    expect((await submit(300)).statusCode).toBe(409);
    await webhook('waiting');
    expect(await detail()).toMatchObject({ payment_status: 'paid', refunded_cents: 0, refund_pending: true });
    fixture.refunds[0]!.status = 'failed';
    await webhook('failed');
    expect(await detail()).toMatchObject({ payment_status: 'paid', refunded_cents: 0, refund_pending: false });
    expect((await submit(500)).json().status).toBe('pending');
    fixture.refunds[1]!.status = 'succeeded';
    await webhook('partial');
    await webhook('partial');
    expect(await detail()).toMatchObject({ payment_status: 'partially_refunded', refunded_cents: 500, refund_pending: false });
    expect((await submit(701)).json().error).toBe('refund_amount_exceeds_remaining');
    expect((await submit(700)).json().status).toBe('pending');
    fixture.refunds[2]!.status = 'succeeded';
    await webhook('complete');
    expect(await detail()).toMatchObject({ payment_status: 'refunded', refunded_cents: 1200, refund_pending: false });

    const paypal = await t.db.insertInto('orders').values({ store_id: store, order_number: 1002, customer_id: null,
      email: null, currency: 'USD', subtotal_cents: 900, total_cents: 900, discount_cents: 0, shipping_cents: 0,
      tax_cents: 0, status: 'open', payment_status: 'pending', fulfilment_status: 'unfulfilled' }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('paypal_transactions').values({ store_id: store, order_id: paypal.id, purpose: 'store_order',
      theme_id: null, plan_id: null, buyer_user_id: null, paypal_merchant_id: 'merchant_fixture', paypal_capture_id: null,
      amount_cents: 900, currency: 'USD', status: 'created', paypal_order_id: 'order_fixture' }).execute();
    const confirmation = await settlePayPalOrder(t.db, { paypalOrderId: 'order_fixture', captureId: 'capture_fixture', amountCents: 900, currency: 'USD' });
    expect(confirmation.ok).toBe(true);
    const paypalUrl = '/v1/stores/' + store + '/orders/' + paypal.id;
    const request = await t.app.inject({ method: 'POST', url: paypalUrl + '/refunds', headers, payload: { amountCents: 300 } });
    expect(request.json().status, request.body).toBe('pending');
    const refund = { captureId: 'capture_fixture', refundId: 'refund_test', refundedAmountCents: 300, currency: 'USD' };
    expect((await recordPayPalRefund(t.db, refund)).ok).toBe(true);
    expect((await recordPayPalRefund(t.db, refund)).ok).toBe(true);
    const updated = await t.app.inject({ method: 'GET', headers, url: paypalUrl });
    expect(updated.json().order).toMatchObject({ payment_method: 'paypal', payment_status: 'partially_refunded', refunded_cents: 300, refund_pending: false });
    expect(await review()).toMatchObject({ checked: 2, flagged: 0, totals: [
      { provider: 'paypal', currency: 'USD', gross: '900', refunds: '300', net: '600' },
      { provider: 'stripe', currency: 'USD', gross: '1200', refunds: '1200', net: '0' },
    ] });
    await t.db.updateTable('orders').set({ payment_method: null, total_cents: 1000 }).where('id', '=', order.id).execute();
    await t.db.updateTable('payment_provider_refunds').set({ currency: 'JMD' }).where('order_id', '=', paypal.id).execute();
    const first = await review('?limit=1');
    const second = await review('?limit=1&offset=1');
    expect(first).toMatchObject({ checked: 2, flagged: 2, totals: [] });
    expect([...first.items, ...second.items]).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: order.id, issues: ['method', 'amount'] }),
      expect.objectContaining({ id: paypal.id, issues: ['refund_records'] }),
    ]));
    expect((await detail()).payment_method).toBeNull();
    await t.db.insertInto('stripe_store_payments').values({ store_id: store, order_id: order.id,
      amount_cents: 1200, currency: 'USD', status: 'succeeded', payment_intent_id: 'pi_duplicate' }).execute();
    const missing = await t.db.insertInto('orders').values({ store_id: store, order_number: 1003, customer_id: null,
      email: null, currency: 'JMD', subtotal_cents: 800, total_cents: 800, discount_cents: 0, shipping_cents: 0,
      tax_cents: 0, status: 'open', payment_method: 'stripe', payment_status: 'paid', fulfilment_status: 'unfulfilled' })
      .returning('id').executeTakeFirstOrThrow();
    const discrepancies = await review();
    expect(discrepancies.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: order.id, issues: ['multiple_payments'] }),
      expect.objectContaining({ id: missing.id, issues: ['missing_payment'] }),
    ]));
    await t.db.insertInto('stripe_store_payments').values({ store_id: store, order_id: missing.id,
      amount_cents: 800, currency: 'JMD', status: 'succeeded', payment_intent_id: 'pi_jmd' }).execute();
    expect(await review()).toMatchObject({ checked: 3, flagged: 2, totals: [{ currency: 'JMD', net: '800' }] });
    const otherStore = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Other account' } })).json().id;
    const otherReport = await t.app.inject({ method: 'GET', headers, url: '/v1/stores/' + otherStore + '/orders/payment-review' });
    expect(otherReport.json()).toMatchObject({ checked: 0, flagged: 0, totals: [], items: [] });
  } finally {
    vi.unstubAllEnvs();
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);
