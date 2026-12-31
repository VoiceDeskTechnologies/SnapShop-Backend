import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers.js';

let t: Awaited<ReturnType<typeof createTestDb>>;
let owner: string;
let outsider: string;
let storeId: string;
const auth = (id: string) => ({ authorization: `Bearer ${id}` });

beforeAll(async () => {
  t = await createTestDb();
  owner = await t.addUser('notification-template-owner@example.com');
  outsider = await t.addUser('notification-template-outsider@example.com');
  storeId = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Template store' } })).json().id;
}, 60_000);
afterAll(async () => { await t.app.close(); await t.db.destroy(); });

describe('store notification templates', () => {
  it('persists a structured template, rejects unsafe block types, and isolates stores', async () => {
    const base = `/v1/stores/${storeId}/notification-templates`;
    const content = [{ id: 'heading_1', type: 'heading', text: 'Order {{order.number}}', align: 'center' }];
    const saved = await t.app.inject({ method: 'PUT', url: `${base}/order_confirmation`, headers: auth(owner), payload: { subject: 'Order confirmed', previewText: 'Thanks for your order', content, enabled: true } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().template).toMatchObject({ notification_key: 'order_confirmation', subject: 'Order confirmed', content, enabled: true });
    expect((await t.app.inject({ method: 'GET', url: base, headers: auth(owner) })).json().templates).toHaveLength(1);
    expect((await t.app.inject({ method: 'GET', url: base, headers: auth(outsider) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/order_confirmation`, headers: auth(owner), payload: { subject: 'No', previewText: '', enabled: true, content: [{ id: 'bad', type: 'script', text: 'alert(1)' }] } })).statusCode).toBe(400);
  });

  it('restores the KwikPages default by deleting only this store’s override', async () => {
    const url = `/v1/stores/${storeId}/notification-templates/order_confirmation`;
    await t.app.inject({ method: 'PUT', url, headers: auth(owner), payload: { subject: 'Custom', previewText: '', content: [], enabled: false } });
    expect((await t.app.inject({ method: 'DELETE', url, headers: auth(owner) })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${storeId}/notification-templates`, headers: auth(owner) })).json().templates).toHaveLength(0);
  });
});
