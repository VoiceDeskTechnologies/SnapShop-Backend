import { expect, it } from 'vitest';
import { createTestDb } from './helpers.js';

it('tracks manual orders from creation to payment, split shipment and cancellation without overselling', async () => {
  const t = await createTestDb();
  try {
    const owner = await t.addUser('orders@example.test');
    const headers = { authorization: 'Bearer ' + owner };
    const createStore = async (name: string) => (await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name } })).json().id;
    const store = await createStore('Order shop');
    const other = await createStore('Other shop');
    const base = '/v1/stores/' + store;
    const product = await t.app.inject({ method: 'POST', url: base + '/products', headers,
      payload: { title: 'Satchel', priceCents: 1200, status: 'active', quantity: 5 } });
    expect(product.statusCode, product.body).toBe(201);
    const variantId = (await t.app.inject({ method: 'GET', url: base + '/order-products', headers })).json().items[0].variant_id;
    const stock = async () => (await t.db.selectFrom('inventory_levels').select('available')
      .where('store_id', '=', store).where('variant_id', '=', variantId).executeTakeFirstOrThrow()).available;
    const create = (paymentStatus: string, quantity: number) => t.app.inject({ method: 'POST', url: base + '/orders', headers,
      payload: { paymentStatus, items: [{ variantId, quantity }] } });
    const paid = await create('paid', 2);
    expect(paid.statusCode, paid.body).toBe(201);
    expect(await stock()).toBe(3);
    expect((await create('paid', 4)).statusCode).toBe(409);
    const pending = await create('pending', 2);
    const id = pending.json().order.id;
    const url = base + '/orders/' + id;
    const detail = async () => (await t.app.inject({ method: 'GET', headers, url })).json();
    const confirm = (path: string) => t.app.inject({ method: 'PATCH', headers, url: path + '/manual-payment', payload: {} });
    expect(await stock()).toBe(3);
    expect((await detail()).order.payment_method).toBe('Manual');
    expect((await confirm('/v1/stores/' + other + '/orders/' + id)).statusCode).toBe(404);
    const orderItemId = (await detail()).items[0].id;
    const ship = (quantity: number, trackingUrl = 'https://tracking.example.test/123') => t.app.inject({
      method: 'POST', headers, url: url + '/fulfill', payload: { items: [{ orderItemId, quantity }], trackingNumber: '123', trackingUrl } });
    expect((await ship(1)).statusCode).toBe(409);
    const payment = await confirm(url);
    expect(payment.statusCode, payment.body).toBe(200);
    expect((await confirm(url)).statusCode).toBe(200);
    expect(await stock()).toBe(1);
    expect((await ship(1, 'file:///test')).statusCode).toBe(400);
    const partial = await ship(1);
    expect(partial.json(), partial.body).toMatchObject({ fulfilmentStatus: 'partial', emailStatus: 'skipped' });
    expect((await ship(2)).statusCode).toBe(409);
    expect((await ship(1)).json().fulfilmentStatus).toBe('fulfilled');
    expect((await detail()).fulfillments).toHaveLength(2);
    const legacy = (await create('pending', 2)).json().order.id;
    await t.db.updateTable('orders').set({ payment_method: null }).where('id', '=', legacy).execute();
    const legacyUrl = base + '/orders/' + legacy;
    expect((await confirm(legacyUrl)).json().error).toBe('insufficient_inventory');
    const cancel = await t.app.inject({ method: 'POST', headers, url: legacyUrl + '/cancel' });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect((await confirm(legacyUrl)).statusCode).toBe(409);
    expect((await t.app.inject({ method: 'GET', headers, url: legacyUrl })).json().order.cancelled_at).toBeTruthy();
    expect(await stock()).toBe(1);
    expect((await t.app.inject({ method: 'GET', headers, url: base + '/orders' })).json().total).toBe(3);
    const report = await t.app.inject({ method: 'GET', headers, url: base + '/orders/payment-review' });
    expect(report.json()).toMatchObject({ checked: 0, flagged: 0, totals: [], items: [] });
  } finally {
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);
