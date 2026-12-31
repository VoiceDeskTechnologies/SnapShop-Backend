import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers.js';
import { sql } from 'kysely';

let t: Awaited<ReturnType<typeof createTestDb>>;
let owner: string;
let outsider: string;
let storeId: string;
const auth = (id: string) => ({ authorization: `Bearer ${id}` });

beforeAll(async () => {
  t = await createTestDb();
  owner = await t.addUser('admin-settings-owner@example.com');
  outsider = await t.addUser('admin-settings-outsider@example.com');
  storeId = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Settings test store' } })).json().id;
}, 60_000);
afterAll(async () => { await t.app.close(); await t.db.destroy(); });

it('returns only authorized workspace indicators and rejects non-members', async () => {
  const url = `/v1/stores/${storeId}/workspace-summary`;
  const read = (id: string) => t.app.inject({ method: 'GET', url, headers: auth(id) });
  expect((await read(outsider)).statusCode).toBe(404);
  const staff = await t.addUser('limited-staff@example.com');
  await sql`with role as (insert into roles (store_id, name) values (${storeId}, 'Limited') returning id)
    insert into store_memberships (store_id, user_id, role_id) select ${storeId}, ${staff}, id from role`.execute(t.db);
  const saved = await t.app.inject({ method: 'PUT', url: `/v1/stores/${storeId}/settings/payments`,
    headers: auth(owner), payload: { values: { payment_snap_enabled: true } } });
  expect(saved.statusCode).toBe(200);
  expect((await read(owner)).json()).toEqual({ openOrders: 0, storefrontPublished: false, snapPaymentsEnabled: true });
  expect((await read(staff)).json()).toEqual({ openOrders: 0, storefrontPublished: false, snapPaymentsEnabled: false });
});

describe('shipping administration', () => {
  it('persists zones and rates, prevents overlapping active countries, and scopes data to the store', async () => {
    const base = `/v1/stores/${storeId}/shipping`;
    const zone = await t.app.inject({ method: 'POST', url: `${base}/zones`, headers: auth(owner), payload: { name: 'Jamaica', countryCodes: ['JM'], regions: ['Kingston'], active: true } });
    expect(zone.statusCode).toBe(201);
    expect((await t.app.inject({ method: 'POST', url: `${base}/zones`, headers: auth(owner), payload: { name: 'Domestic', countryCodes: ['JM'], regions: [], active: true } })).statusCode).toBe(409);
    const rate = await t.app.inject({ method: 'POST', url: `${base}/zones/${zone.json().id}/rates`, headers: auth(owner), payload: { name: 'Standard', rateType: 'flat', priceCents: 500, minOrderCents: null, maxOrderCents: null, minWeightGrams: null, maxWeightGrams: null, deliveryEstimate: '2–4 business days', active: true } });
    expect(rate.statusCode).toBe(201);
    const savedRate = (await t.app.inject({ method: 'GET', url: base, headers: auth(owner) })).json().zones[0].rates[0] as { name: string; price_cents: number | string };
    expect({ ...savedRate, price_cents: Number(savedRate.price_cents) }).toMatchObject({ name: 'Standard', price_cents: 500 });
    expect((await t.app.inject({ method: 'GET', url: base, headers: auth(outsider) })).statusCode).toBe(404);
  });
});

describe('navigation menu administration', () => {
  it('saves nested menu trees, updates primary designation, and rejects unsafe destinations', async () => {
    const base = `/v1/stores/${storeId}/navigation-menus`;
    const id = '00000000-0000-4000-8000-000000000001';
    const child = '00000000-0000-4000-8000-000000000002';
    const menu = await t.app.inject({ method: 'POST', url: base, headers: auth(owner), payload: { name: 'Main Menu', location: 'main', isPrimary: true, items: [{ id, label: 'Shop', href: '/products', type: 'custom', children: [{ id: child, label: 'New', href: '/collections/new', type: 'collection', children: [] }] }] } });
    expect(menu.statusCode).toBe(201);
    expect((await t.app.inject({ method: 'GET', url: base, headers: auth(owner) })).json().items[0].items[0].children).toHaveLength(1);
    const unsafe = await t.app.inject({ method: 'PUT', url: `${base}/${menu.json().id}`, headers: auth(owner), payload: { name: 'Main Menu', location: 'main', isPrimary: true, items: [{ id, label: 'Bad', href: 'javascript:alert(1)', type: 'external', children: [] }] } });
    expect(unsafe.statusCode).toBe(400);
  });
});

describe('contextual setup checklist', () => {
  it('persists dismissed optional tasks per store and hides them from the overview', async () => {
    const path = `/v1/stores/${storeId}/setup-checklist/custom_domain/dismiss`;
    expect((await t.app.inject({ method: 'POST', url: path, headers: auth(owner) })).statusCode).toBe(200);
    const overview = await t.app.inject({ method: 'GET', url: `/v1/stores/${storeId}/overview?days=1`, headers: auth(owner) });
    expect(overview.statusCode).toBe(200);
    expect(overview.json().setupChecklist.some((item: { key: string }) => item.key === 'custom_domain')).toBe(false);
    expect((await t.app.inject({ method: 'POST', url: path, headers: auth(outsider) })).statusCode).toBe(404);
  });
});

describe('platform announcement presentation and decor', () => {
  const base = '/v1/platform/announcements';
  const design = {
    placement: 'both', barMotion: 'bounce', speed: 21, popupPreset: 'jamaica', effect: 'ribbons',
    background: '#103A28', text: '#FFFCE8', accent: '#FFD55A',
    imageUrl: '', actionLabel: 'Get help', actionUrl: '/help-support',
  };

  it('publishes targeted motion, updates existing notices, and cleans up presentation on deletion', async () => {
    const admin = await t.addUser('platform-presentation-admin@example.com');
    await t.db.insertInto('platform_admins').values({
      user_id: admin, email: 'platform-presentation-admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null,
    }).execute();
    const headers = auth(admin);
    const notice = {
      title: 'Independence greetings', message: 'Celebrate with KwikPages', kind: 'success',
      audience: 'selected_merchants', targetIds: [owner], startsAt: '2025-01-01T00:00:00Z',
      expiresAt: null, active: true, dismissible: true, presentation: design,
    };
    expect((await t.app.inject({ method: 'POST', url: base, headers: auth(owner), payload: notice })).statusCode).toBe(403);
    const saved = await t.app.inject({ method: 'POST', url: base, headers, payload: notice });
    expect(saved.statusCode).toBe(201);
    const id = saved.json().announcement.id;
    const reader = '/v1/stores/' + storeId + '/platform-announcements';
    const read = () => t.app.inject({ method: 'GET', url: reader, headers: auth(owner) });
    expect((await read()).json().announcements).toEqual(expect.arrayContaining([expect.objectContaining({ id, presentation: design })]));
    expect((await t.app.inject({ method: 'GET', url: reader, headers: auth(outsider) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: base + '/' + id, headers, payload: {
      ...notice, presentation: { ...design, placement: 'popup', speed: 15 },
    } })).statusCode).toBe(200);
    expect((await read()).json().announcements.find((item: { id: string }) => item.id === id)?.presentation).toMatchObject({ placement: 'popup', speed: 15 });
    expect((await t.app.inject({ method: 'POST', url: reader + '/' + id + '/dismiss', headers: auth(owner) })).statusCode).toBe(204);
    expect((await read()).json().announcements).toEqual([]);
    expect((await t.app.inject({ method: 'DELETE', url: base + '/' + id, headers })).statusCode).toBe(200);
    expect(await t.db.selectFrom('platform_settings').select('setting_key').where('setting_key', '=', 'announcement.design.' + id).execute()).toEqual([]);
  });

  it('persists a seasonal preset and rejects unsupported presets', async () => {
    const admin = await t.addUser('platform-appearance-admin@example.com');
    await t.db.insertInto('platform_admins').values({
      user_id: admin, email: 'platform-appearance-admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null,
    }).execute();
    const valid = { preset: 'emancipation', ornament: true, motion: false, accents: true };
    const save = (value: unknown) => t.app.inject({ method: 'PUT', url: '/v1/platform/settings', headers: auth(admin), payload: { values: { 'platform.appearance': value } } });
    expect((await save({ ...valid, preset: 'invalid' })).statusCode).toBe(400);
    expect((await save(valid)).statusCode).toBe(200);
    const result = await t.app.inject({ method: 'GET', url: '/v1/platform/public-settings', headers: auth(owner) });
    expect(result.statusCode).toBe(200);
    expect(result.json().settings).toContainEqual({ setting_key: 'platform.appearance', value: valid });
  });
});
