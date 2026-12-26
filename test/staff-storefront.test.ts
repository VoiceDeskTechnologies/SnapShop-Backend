import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { createTestDb } from './helpers.js';

let t: Awaited<ReturnType<typeof createTestDb>>;
let owner: string;
let invited: string;
let outsider: string;
let store: string;
const auth = (id: string) => ({ authorization: `Bearer ${id}` });

beforeAll(async () => {
  t = await createTestDb();
  owner = await t.addUser('owner@example.com');
  invited = await t.addUser('staff@example.com');
  outsider = await t.addUser('other@example.com');
  const res = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Test Store' } });
  expect(res.statusCode).toBe(201);
  store = res.json().id;
}, 60_000);

afterAll(async () => { await t.app.close(); await t.db.destroy(); });

describe('guest shopping bag', () => {
  it('persists the browser payload, supports older lists and isolates stores and sessions', async () => {
    const session = crypto.randomUUID();
    const headers = { 'x-snapshop-cart-session': session };
    const create = async (name: string) => {
      const res = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name } });
      expect(res.statusCode).toBe(201);
      return res.json().id;
    };
    const id = await create('Bag One');
    await create('Bag Two');
    const product = await t.app.inject({ method: 'POST', url: `/v1/stores/${id}/products`, headers: auth(owner),
      payload: { title: 'Cotton tote', priceCents: 1900, quantity: 12, status: 'active' } });
    expect(product.statusCode).toBe(201);
    const url = '/public/stores/bag-one/cart';
    const get = async (slug = 'bag-one', key = session) => {
      const result = await t.app.inject({ method: 'GET', url: '/public/stores/' + slug + '/cart',
        headers: { 'x-snapshop-cart-session': key } });
      expect(result.statusCode).toBe(200);
      return result.json().quantities;
    };
    const line = { productHandle: 'cotton-tote', quantity: 2 };
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: { items: [line] } })).statusCode).toBe(200);
    expect(await get()).toEqual({ 'cotton-tote': 2 });
    expect(await get('bag-one', crypto.randomUUID())).toEqual({});
    expect(await get('bag-two')).toEqual({});
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: { items: [{ ...line, quantity: 100 }] } })).statusCode).toBe(400);
    expect(await get()).toEqual({ 'cotton-tote': 2 });
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: [line, line] })).statusCode).toBe(200);
    expect(await get()).toEqual({ 'cotton-tote': 4 });
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: { items: [] } })).statusCode).toBe(200);
    expect(await get()).toEqual({});
  });
});

describe('staff and custom roles', () => {
  it('creates a scoped role and requires a matching verified email to accept a one-time invitation', async () => {
    const role = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/roles`, headers: auth(owner),
      payload: { name: 'Catalogue', permissions: ['products:read'] } });
    expect(role.statusCode).toBe(201);
    const invitation = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/invitations`, headers: auth(owner),
      payload: { email: 'STAFF@example.com', roleId: role.json().id } });
    expect(invitation.statusCode).toBe(201);
    const token = invitation.json().token;
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(outsider), payload: { token } })).statusCode).toBe(400);
    await t.client.query('update auth.users set email_confirmed_at = null where id = $1', [invited]);
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(invited), payload: { token } })).statusCode).toBe(400);
    await t.client.query('update auth.users set email_confirmed_at = now() where id = $1', [invited]);
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(invited), payload: { token } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(invited), payload: { token } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/products`, headers: auth(invited) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/staff`, headers: auth(invited) })).statusCode).toBe(403);
    const stored = await t.client.query<{ token_hash: string }>('select token_hash from staff_invitations');
    expect(stored.rows[0]!.token_hash).not.toContain(token);
  });

  it('rejects role grants beyond the caller permissions and non-member access', async () => {
    const denied = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/roles`, headers: auth(invited),
      payload: { name: 'Escalate', permissions: ['staff:write'] } });
    expect(denied.statusCode).toBe(403);
    const hidden = await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/staff`, headers: auth(outsider) });
    expect(hidden.statusCode).toBe(404);
  });

  it('prevents a manager from granting permissions they lack and honors revocation', async () => {
    const manager = await t.addUser('manager@example.com');
    const managerRole = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/roles`, headers: auth(owner),
      payload: { name: 'Manager', permissions: ['staff:read', 'staff:write'] } });
    const first = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/invitations`, headers: auth(owner),
      payload: { email: 'manager@example.com', roleId: managerRole.json().id } });
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(manager),
      payload: { token: first.json().token } })).statusCode).toBe(200);
    const escalate = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/roles`, headers: auth(manager),
      payload: { name: 'Too powerful', permissions: ['products:write'] } });
    expect(escalate.statusCode).toBe(403);
    const roles = (await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/staff`, headers: auth(owner) })).json().roles;
    const admin = roles.find((r: { name: string }) => r.name === 'Admin');
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/invitations`, headers: auth(manager),
      payload: { email: 'other@example.com', roleId: admin.id } })).statusCode).toBe(403);
    const invitation = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/invitations`, headers: auth(owner),
      payload: { email: 'other@example.com', roleId: managerRole.json().id } });
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/invitations/${invitation.json().id}/revoke`,
      headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: '/v1/invitations/accept', headers: auth(outsider),
      payload: { token: invitation.json().token } })).statusCode).toBe(400);
  });
});

describe('settings and public storefront', () => {
  it('keeps contact details private unless explicitly published and enforces store permissions', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Contact Store' } });
    const id = created.json().id;
    const path = `/v1/stores/${id}/settings/contact`;
    const publicUrl = '/public/stores/contact-store';
    const details = { email: 'shop@example.com', phone: '+1 555 555 0100', address: 'Example address', showOnStorefront: false };
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(owner) })).json().contact)
      .toEqual({ email: null, phone: null, address: null, show_on_storefront: false });
    expect((await t.app.inject({ method: 'PUT', url: path, headers: auth(owner), payload: { ...details, email: 'bad email' } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'PUT', url: path, headers: auth(owner), payload: details })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(outsider) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/settings/contact`, headers: auth(invited) })).statusCode).toBe(403);
    expect(await t.asUser(outsider, `select * from store_contact_details where store_id = '${id}'`)).toHaveLength(0);
    expect(await t.asUser(owner, `update store_contact_details set show_on_storefront = true where store_id = '${id}' returning store_id`)).toHaveLength(0);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${id}/storefront/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().contact).toBeNull();
    expect((await t.app.inject({ method: 'PUT', url: path, headers: auth(owner), payload: { ...details, showOnStorefront: true } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().contact)
      .toEqual({ email: details.email, phone: details.phone, address: details.address });
    expect((await t.app.inject({ method: 'PUT', url: path, headers: auth(owner),
      payload: { email: null, phone: null, address: null, showOnStorefront: false } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().contact).toBeNull();
    const audits = await t.db.selectFrom('audit_logs').select('action').where('store_id', '=', id).execute();
    expect(audits.map((row) => row.action)).toContain('settings.contact_updated');
  });

  it('requires permission and validates settings', async () => {
    const invalid = await t.app.inject({ method: 'PATCH', url: `/v1/stores/${store}/settings`, headers: auth(owner),
      payload: { name: 'New name', timezone: 'not/a-zone', locale: 'en' } });
    expect(invalid.statusCode).toBe(400);
    const res = await t.app.inject({ method: 'PATCH', url: `/v1/stores/${store}/settings`, headers: auth(owner),
      payload: { name: 'New name', timezone: 'America/Jamaica', locale: 'en-JM' } });
    expect(res.statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PATCH', url: `/v1/stores/${store}/settings`, headers: auth(invited), payload: {} })).statusCode).toBe(403);
    const rows = await t.asUser(owner, `update stores set name = 'bypass' where id = '${store}' returning id`);
    expect(rows).toHaveLength(0);
  });

  describe('storefront content pages', () => {
    it('isolates drafts and tenants, publishes snapshots, unpublishes and deletes pages', async () => {
      const contentStore = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Content Store' } });
      expect(contentStore.statusCode).toBe(201);
      const contentStoreId = contentStore.json().id;
      const root = `/v1/stores/${contentStoreId}/pages`;
      const publicUrl = '/public/stores/content-store/pages/about-us';
      const create = await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { handle: 'about-us', title: 'About us', body: 'Original text' } });
      expect(create.statusCode).toBe(201);
      const id = create.json().id;
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { handle: 'about-us', title: 'Duplicate', body: '' } })).statusCode).toBe(409);
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { handle: '../invalid', title: 'Invalid', body: '' } })).statusCode).toBe(400);
      expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/pages`, headers: auth(invited) })).statusCode).toBe(403);
      expect((await t.app.inject({ method: 'GET', url: root, headers: auth(outsider) })).statusCode).toBe(404);
      expect(await t.asUser(invited, `select id from content_pages where id = '${id}'`)).toHaveLength(0);
      expect(await t.asUser(owner, `update content_pages set title = 'bypass' where id = '${id}' returning id`)).toHaveLength(0);

      const another = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(outsider), payload: { name: 'Other Store' } });
      expect((await t.app.inject({ method: 'PUT', url: `/v1/stores/${another.json().id}/pages/${id}`, headers: auth(outsider),
        payload: { title: 'Wrong tenant', body: '' } })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${contentStoreId}/storefront/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'PUT', url: `${root}/${id}`, headers: auth(owner),
        payload: { title: 'New draft', body: 'Unpublished edit' } })).statusCode).toBe(200);
      const published = await t.app.inject({ method: 'GET', url: publicUrl });
      expect(published.statusCode).toBe(200);
      expect(published.json()).toMatchObject({ title: 'About us', body: 'Original text' });
      const storefront = await t.app.inject({ method: 'GET', url: '/public/stores/content-store' });
      expect(storefront.json().pages).toEqual([{ handle: 'about-us', title: 'About us' }]);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/unpublish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().title).toBe('New draft');
      expect((await t.app.inject({ method: 'DELETE', url: `${root}/${id}`, headers: auth(owner) })).statusCode).toBe(204);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
    });
  });

  describe('store policies', () => {
    it('enforces permissions and tenant isolation, and publishes only saved, complete policy snapshots', async () => {
      const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Policy Store' } });
      const storeId = created.json().id;
      const root = `/v1/stores/${storeId}/policies`;
      const publicUrl = '/public/stores/policy-store/policies/refund-policy';
      const reader = await t.addUser('policy-reader@example.com');
      const role = await t.app.inject({ method: 'POST', url: `/v1/stores/${storeId}/roles`, headers: auth(owner),
        payload: { name: 'Policy reader', permissions: ['settings:read'] } });
      await t.client.query('insert into store_memberships (store_id, user_id, role_id) values ($1, $2, $3)', [storeId, reader, role.json().id]);

      expect((await t.app.inject({ method: 'GET', url: root })).statusCode).toBe(401);
      expect((await t.app.inject({ method: 'GET', url: root, headers: auth(outsider) })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(reader), payload: {} })).statusCode).toBe(403);
      const draft = { kind: 'refund', handle: 'refund-policy', title: 'Refund policy', body: '{{Describe your returns}}' };
      const policy = await t.app.inject({ method: 'POST', url: root, headers: auth(owner), payload: draft });
      expect(policy.statusCode).toBe(201);
      const id = policy.json().id;
      expect((await t.app.inject({ method: 'GET', url: root, headers: auth(reader) })).json().items).toMatchObject([{ id, body: draft.body }]);
      expect((await t.app.inject({ method: 'GET', url: root, headers: auth(reader) })).json().storefrontPublished).toBe(false);
      expect(await t.asUser(reader, `select id from store_policies where id = '${id}'`)).toHaveLength(1);
      expect(await t.asUser(outsider, `select id from store_policies where id = '${id}'`)).toHaveLength(0);
      expect(await t.asUser(owner, `update store_policies set body = 'bypass' where id = '${id}' returning id`)).toHaveLength(0);
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(owner), payload: draft })).statusCode).toBe(409);
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { ...draft, kind: 'custom' } })).statusCode).toBe(400);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/publish`, headers: auth(owner) })).statusCode).toBe(422);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);

      const otherStore = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(outsider), payload: { name: 'Other Policy Store' } });
      expect((await t.app.inject({ method: 'PUT', url: `/v1/stores/${otherStore.json().id}/policies/${id}`, headers: auth(outsider),
        payload: { title: 'Wrong tenant', body: 'No' } })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'PUT', url: `${root}/${id}`, headers: auth(owner),
        payload: { title: 'Returns', body: 'Original policy' } })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${storeId}/storefront/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: root, headers: auth(reader) })).json().storefrontPublished).toBe(true);
      expect((await t.app.inject({ method: 'PUT', url: `${root}/${id}`, headers: auth(owner),
        payload: { title: 'Changed draft', body: 'Unpublished edit' } })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).json()).toMatchObject({ title: 'Returns', body: 'Original policy' });
      expect((await t.app.inject({ method: 'GET', url: '/public/stores/policy-store' })).json().policies)
        .toEqual([{ handle: 'refund-policy', title: 'Returns' }]);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/unpublish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${id}/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().title).toBe('Changed draft');
      expect((await t.app.inject({ method: 'DELETE', url: `${root}/${id}`, headers: auth(owner) })).statusCode).toBe(204);
      expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
      const audits = await t.db.selectFrom('audit_logs').select('action').where('store_id', '=', storeId).execute();
      expect(audits.map((row) => row.action)).toEqual(expect.arrayContaining([
        'policy.created', 'policy.updated', 'policy.published', 'policy.unpublished', 'policy.deleted',
      ]));
    });

    it('validates standard and custom policy URLs and rejects blank drafts at publication', async () => {
      const root = `/v1/stores/${store}/policies`;
      expect((await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { kind: 'privacy', handle: 'wrong', title: 'Privacy', body: '' } })).statusCode).toBe(400);
      const custom = await t.app.inject({ method: 'POST', url: root, headers: auth(owner),
        payload: { kind: 'custom', handle: 'accessibility', title: 'Accessibility', body: '  ' } });
      expect(custom.statusCode).toBe(201);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${custom.json().id}/publish`, headers: auth(owner) })).statusCode).toBe(422);
      expect((await t.app.inject({ method: 'PUT', url: `${root}/${custom.json().id}`, headers: auth(owner),
        payload: { title: 'Accessibility', body: 'Contact us for assistance.' } })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'POST', url: `${root}/${custom.json().id}/publish`, headers: auth(owner) })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'DELETE', url: `${root}/${custom.json().id}`, headers: auth(owner) })).statusCode).toBe(204);
    });
  });

  it('keeps domain ownership pending and blocks direct verification', async () => {
    const added = await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/domains`, headers: auth(owner), payload: { hostname: 'shop.example.com' } });
    expect(added.statusCode).toBe(201);
    const domains = await t.app.inject({ method: 'GET', url: `/v1/stores/${store}/domains`, headers: auth(owner) });
    expect(domains.json().domains.find((d: { hostname: string }) => d.hostname === 'shop.example.com').status).toBe('pending');
    const rows = await t.asUser(owner, `update store_domains set status = 'verified', verified_at = now() where id = '${added.json().id}' returning id`);
    expect(rows).toHaveLength(0);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/domains`, headers: auth(owner), payload: { hostname: 'https://example.com' } })).statusCode).toBe(400);
  });

  it('exposes only published configurations and active products, without authentication', async () => {
    const url = '/public/stores/test-store';
    expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(404);
    await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/products`, headers: auth(owner),
      payload: { title: 'Visible', priceCents: 500, status: 'active' } });
    await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/products`, headers: auth(owner),
      payload: { title: 'Hidden', priceCents: 200, status: 'draft' } });
    const save = await t.app.inject({ method: 'PUT', url: `/v1/stores/${store}/storefront`, headers: auth(owner),
      payload: { headline: 'Hello shoppers', description: 'Our store' } });
    expect(save.statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/storefront/publish`, headers: auth(owner) })).statusCode).toBe(200);
    await t.app.inject({ method: 'PUT', url: `/v1/stores/${store}/storefront`, headers: auth(owner),
      payload: { headline: 'Unpublished edit', description: '' } });
    const publicPage = await t.app.inject({ method: 'GET', url });
    expect(publicPage.statusCode).toBe(200);
    expect(publicPage.json().theme.headline).toBe('Hello shoppers');
    expect(publicPage.json().products.map((p: { title: string }) => p.title)).toEqual(['Visible']);
    expect(publicPage.json()).not.toHaveProperty('id');
  });

  it('installs only supported designs in the draft and publishes them separately', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Design Store' } });
    const id = created.json().id;
    const base = `/v1/stores/${id}/storefront`;
    const publicUrl = '/public/stores/design-store';
    const install = { theme: 'fashion-snapshop', layout: 'bold-streetwear' };
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PUT', url: `/v1/stores/${store}/storefront/design`, headers: auth(invited), payload: install })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(outsider), payload: install })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(invited), payload: install })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(owner), payload: { theme: 'fashion-snapshop', layout: 'unknown' } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(owner), payload: { theme: 'other', layout: 'home-1' } })).statusCode).toBe(400);
    for (const layout of ['editorial-luxe', 'modern-boutique']) {
      expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(owner), payload: { theme: 'fashion-snapshop', layout } })).statusCode).toBe(200);
      expect((await t.app.inject({ method: 'GET', url: base, headers: auth(owner) })).json().draft.design).toEqual({ theme: 'fashion-snapshop', layout });
    }
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(owner), payload: install })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme.design).toBeUndefined();
    expect((await t.app.inject({ method: 'PUT', url: base, headers: auth(owner), payload: { headline: 'Real store', description: 'Our products' } })).statusCode).toBe(200);
    const draft = (await t.app.inject({ method: 'GET', url: base, headers: auth(owner) })).json().draft;
    expect(draft).toMatchObject({ headline: 'Real store', description: 'Our products', design: install });
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme).toMatchObject(draft);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(owner), payload: { theme: 'default' } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme.design).toEqual(install);
  });

  it('stores optimized hero uploads privately until publication and preserves the published image during draft changes', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Image Store' } });
    const id = created.json().id;
    const base = `/v1/stores/${id}/storefront`;
    const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 220, g: 20, b: 10, alpha: 0.4 } } }).png().toBuffer();
    const upload = { data: png.toString('base64'), alt: 'A red sample' };
    expect((await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(outsider), payload: upload })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/storefront/hero-image`, headers: auth(invited), payload: upload })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: { data: 'YWJj', alt: '' } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: { data: '!!!', alt: '' } })).statusCode).toBe(400);
    const oversized = Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64');
    expect((await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: { data: oversized, alt: '' } })).statusCode).toBe(400);
    const tooManyPixels = await sharp({ create: { width: 4001, height: 4000, channels: 3, background: '#112233' } }).png().toBuffer();
    expect((await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: { data: tooManyPixels.toString('base64'), alt: '' } })).statusCode).toBe(400);
    const first = await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: upload });
    expect(first.statusCode).toBe(200);
    const firstUrl = `/public/stores/image-store/hero-image/${first.json().id}`;
    expect((await t.app.inject({ method: 'GET', url: firstUrl })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/public/stores/test-store/hero-image/${first.json().id}` })).statusCode).toBe(404);
    expect(await t.asUser(owner, `select id from storefront_hero_images where store_id = '${id}'`)).toHaveLength(0);
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    const publicImage = await t.app.inject({ method: 'GET', url: firstUrl });
    expect(publicImage.statusCode).toBe(200);
    expect(publicImage.headers['content-type']).toBe('image/webp');
    expect((await sharp(publicImage.rawPayload).metadata()).hasAlpha).toBe(true);
    const published = (await t.app.inject({ method: 'GET', url: '/public/stores/image-store' })).json().theme;
    expect(published.heroImageAlt).toBe('A red sample');
    const second = await t.app.inject({ method: 'POST', url: `${base}/hero-image`, headers: auth(owner), payload: upload });
    expect(second.statusCode).toBe(200);
    const secondUrl = `/public/stores/image-store/hero-image/${second.json().id}`;
    expect((await t.app.inject({ method: 'GET', url: firstUrl })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: secondUrl })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: firstUrl })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: secondUrl })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'DELETE', url: `${base}/hero-image`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: secondUrl })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: secondUrl })).statusCode).toBe(404);
  });

  it('publishes the chosen announcement independently from later draft changes', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Announcement Store' } });
    const id = created.json().id;
    const base = `/v1/stores/${id}/storefront`;
    const publicUrl = '/public/stores/announcement-store';
    const scrolling = { text: 'New collection', motion: 'scroll' };
    expect((await t.app.inject({ method: 'PUT', url: `${base}/announcement`, headers: auth(outsider), payload: scrolling })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `/v1/stores/${store}/storefront/announcement`, headers: auth(invited), payload: scrolling })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/announcement`, headers: auth(owner), payload: { text: 'Test', motion: 'invalid' } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/announcement`, headers: auth(owner), payload: scrolling })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme.announcement).toEqual(scrolling);
    expect((await t.app.inject({ method: 'PUT', url: `${base}/announcement`, headers: auth(owner), payload: { text: 'Updated', motion: 'still' } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme.announcement).toEqual(scrolling);
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme.announcement).toEqual({ text: 'Updated', motion: 'still' });
  });

  it('serves only active published product images and keeps uploads tenant scoped', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(owner), payload: { name: 'Product Image Store' } });
    const id = created.json().id;
    const base = `/v1/stores/${id}`;
    const product = await t.app.inject({ method: 'POST', url: `${base}/products`, headers: auth(owner), payload: { title: 'Active Headphones', priceCents: 500, status: 'active' } });
    const draft = await t.app.inject({ method: 'POST', url: `${base}/products`, headers: auth(owner), payload: { title: 'Draft Headphones', priceCents: 500, status: 'draft' } });
    const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 20, g: 20, b: 10, alpha: 0.4 } } }).png().toBuffer();
    const payload = { data: png.toString('base64'), alt: 'Headphones' };
    const uploadUrl = `${base}/products/${product.json().id}/image`;
    expect((await t.app.inject({ method: 'POST', url: uploadUrl, headers: auth(outsider), payload })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${store}/products/${product.json().id}/image`, headers: auth(owner), payload })).statusCode).toBe(404);
    const uploaded = await t.app.inject({ method: 'POST', url: uploadUrl, headers: auth(owner), payload });
    expect(uploaded.statusCode).toBe(200);
    const draftUpload = await t.app.inject({ method: 'POST', url: `${base}/products/${draft.json().id}/image`, headers: auth(owner), payload });
    expect(draftUpload.statusCode).toBe(200);
    const imageUrl = `/public/stores/product-image-store/products/active-headphones/image/${uploaded.json().id}`;
    expect((await t.app.inject({ method: 'GET', url: imageUrl })).statusCode).toBe(404);
    expect(await t.asUser(owner, `select id from product_images where store_id = '${id}'`)).toHaveLength(0);
    expect((await t.app.inject({ method: 'POST', url: `${base}/storefront/publish`, headers: auth(owner) })).statusCode).toBe(200);
    const publicImage = await t.app.inject({ method: 'GET', url: imageUrl });
    expect(publicImage.statusCode).toBe(200);
    expect((await sharp(publicImage.rawPayload).metadata()).hasAlpha).toBe(true);
    expect((await t.app.inject({ method: 'GET', url: `/public/stores/product-image-store/products/draft-headphones/image/${draftUpload.json().id}` })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/public/stores/product-image-store' })).json().products)
      .toMatchObject([{ title: 'Active Headphones', image_id: uploaded.json().id, image_alt: 'Headphones', variants: [{ title: 'Default', price_cents: '500', available: 0 }] }]);
    const replaced = await t.app.inject({ method: 'POST', url: uploadUrl, headers: auth(owner), payload });
    expect(replaced.json().id).not.toBe(uploaded.json().id);
    expect((await t.app.inject({ method: 'GET', url: imageUrl })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: uploadUrl, headers: auth(owner) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `/public/stores/product-image-store/products/active-headphones/image/${replaced.json().id}` })).statusCode).toBe(404);
  });
});
