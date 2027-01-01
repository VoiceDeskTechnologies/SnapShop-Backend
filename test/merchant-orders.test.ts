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
    const remove = (path: string) => t.app.inject({ method: 'DELETE', headers, url: path });
    const cancel = await t.app.inject({ method: 'POST', headers, url: legacyUrl + '/cancel' });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect((await confirm(legacyUrl)).statusCode).toBe(409);
    expect((await t.app.inject({ method: 'GET', headers, url: legacyUrl })).json().order.cancelled_at).toBeTruthy();
    expect(await stock()).toBe(1);
    expect((await t.app.inject({ method: 'GET', headers, url: base + '/orders' })).json().total).toBe(3);
    const bulk = (orderIds: string[]) => t.app.inject({ method: 'POST', headers, url: base + '/orders/bulk-delete', payload: { orderIds } });
    const otherOrder = await t.db.insertInto('orders').values({
      store_id: other, order_number: 9999, currency: 'USD', total_cents: 0,
      subtotal_cents: 0, discount_cents: 0, shipping_cents: 0, tax_cents: 0,
      status: 'open', payment_status: 'paid', fulfilment_status: 'unfulfilled',
    }).returning('id').executeTakeFirstOrThrow();
    expect((await bulk([id, otherOrder.id])).statusCode).toBe(404);
    expect((await detail()).order.deleted_at).toBeNull();
    expect((await remove('/v1/stores/' + other + '/orders/' + legacy)).statusCode).toBe(404);
    const paidId = paid.json().order.id;
    expect((await remove(base + '/orders/' + paidId)).statusCode).toBe(204);
    expect((await bulk([id, legacy, id])).json()).toEqual({ deleted: 2 });
    expect((await bulk([id, legacy])).json()).toEqual({ deleted: 0 });
    const list = await t.app.inject({ method: 'GET', headers, url: base + '/orders' });
    expect(list.json()).toMatchObject({ total: 0, items: [] });
    const retained = await detail();
    expect(retained.order).toMatchObject({ payment_status: 'paid', fulfilment_status: 'fulfilled', deleted_at: expect.any(String) });
    expect(retained.fulfillments).toHaveLength(2);
    expect(retained.items).toHaveLength(1);
    expect(await stock()).toBe(1);
    const deletedEvents = await t.db.selectFrom('audit_logs').select('entity_id').where('action', '=', 'order.deleted').execute();
    expect(deletedEvents.map(event => event.entity_id).sort()).toEqual([paidId, id, legacy].sort());
    const report = await t.app.inject({ method: 'GET', headers, url: base + '/orders/payment-review' });
    expect(report.json()).toMatchObject({ checked: 0, flagged: 0, totals: [], items: [] });

    await t.client.exec('alter table public.orders drop column deleted_at');
    const beforeMigration = await t.app.inject({ method: 'GET', headers, url: base + '/orders?paymentStatus=paid&limit=1' });
    expect(beforeMigration.statusCode, beforeMigration.body).toBe(200);
    expect(beforeMigration.json()).toMatchObject({ total: 2, canManage: true, deletionAvailable: false });
    expect(beforeMigration.json().items).toHaveLength(1);
    const unavailable = await bulk([id]);
    expect(unavailable.statusCode, unavailable.body).toBe(503);
    expect(unavailable.json().error).toBe('order_deletion_migration_required');
    expect((await remove(url)).statusCode).toBe(503);
  } finally {
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);
