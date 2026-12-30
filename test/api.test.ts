import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSupabaseVerifier } from '../src/auth.js';
import { createTestDb } from './helpers.js';

type Ctx = Awaited<ReturnType<typeof createTestDb>>;
let t: Ctx;
let alice: string;
let bob: string;
let carol: string;
let aliceStore: string;

const headers = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  t = await createTestDb();
  alice = await t.addUser('alice@example.com');
  bob = await t.addUser('bob@example.com');
  carol = await t.addUser('carol@example.com');
  const res = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(alice), payload: { name: 'Alice Goods' } });
  expect(res.statusCode).toBe(201);
  aliceStore = res.json().id;
}, 60_000);

afterAll(async () => {
  await t.app.close();
});

describe('deployment health', () => {
  it('reports liveness and checks the migrated database without authentication', async () => {
    const live = await t.app.inject({ method: 'GET', url: '/health' });
    const ready = await t.app.inject({ method: 'GET', url: '/ready' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready' });
  });
});

describe('authentication', () => {
  it('rejects requests without a valid token', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: '/v1/me', headers: headers('garbage') })).statusCode).toBe(401);
  });

  it('verifies Supabase-style HS256 tokens and rejects wrong signatures', async () => {
    const secret = 'a-test-secret-that-is-long-enough';
    const verify = createSupabaseVerifier('https://test-project.supabase.co', secret);
    const sign = (s: string) =>
      new SignJWT({ email: 'x@y.z' }).setProtectedHeader({ alg: 'HS256' }).setSubject('u1').setAudience('authenticated')
        .setExpirationTime('5m').sign(new TextEncoder().encode(s));
    expect((await verify(await sign(secret))).id).toBe('u1');
    await expect(verify(await sign('another-secret-that-is-long-enough'))).rejects.toThrow();
  });
});

describe('merchant billing documents', () => {
  it('isolates billing documents and handles stores without a Stripe subscription', async () => {
    const path = '/v1/stores/' + aliceStore + '/billing/stripe';
    const invoices = await t.app.inject({ method: 'GET', url: path + '/invoices', headers: headers(alice) });
    expect(invoices.statusCode).toBe(200);
    expect(invoices.json()).toEqual({ connected: false, invoices: [], currentPeriodEnd: null });
    const otherStore = await t.app.inject({ method: 'GET', url: path + '/invoices', headers: headers(bob) });
    expect(otherStore.statusCode).toBe(404);
    const portal = await t.app.inject({ method: 'POST', url: path + '/portal', headers: headers(alice) });
    expect(portal.statusCode).toBe(409);
  });
});

describe('multi-store tenancy', () => {
  it('lets a user create a store and become its owner with a default location and domain', async () => {
    const me = await t.app.inject({ method: 'GET', url: '/v1/me', headers: headers(alice) });
    expect(me.json().stores).toMatchObject([{ id: aliceStore, role: 'Owner', slug: 'alice-goods' }]);
    const detail = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}`, headers: headers(alice) });
    expect(detail.json().domains).toMatchObject([{ hostname: 'alice-goods.snapshop.app', is_primary: true, status: 'verified' }]);
    expect(detail.json().permissions).toContain('store:delete');
  });

  it('supports one account owning several stores', async () => {
    const second = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(alice), payload: { name: 'Alice Books' } });
    expect(second.statusCode).toBe(201);
    const me = await t.app.inject({ method: 'GET', url: '/v1/me', headers: headers(alice) });
    expect(me.json().stores).toHaveLength(2);
  });

  it('rejects duplicate slugs and invalid input', async () => {
    const dup = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(bob), payload: { name: 'Alice Goods' } });
    expect(dup.statusCode).toBe(409);
    const bad = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(bob), payload: { name: '' } });
    expect(bad.statusCode).toBe(400);
  });

  it("hides a store from non-members (404) on every module", async () => {
    for (const path of ['', '/products', '/orders', '/customers', '/overview']) {
      const res = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}${path}`, headers: headers(bob) });
      expect(res.statusCode, path).toBe(404);
    }
  });

  it('enforces role permissions for staff members', async () => {
    const staffRole = await t.client.query<{ id: string }>("select id from roles where name = 'Staff' and store_id is null");
    await t.client.query('insert into store_memberships (store_id, user_id, role_id) values ($1, $2, $3)', [
      aliceStore,
      carol,
      staffRole.rows[0]!.id,
    ]);
    const ok = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/products`, headers: headers(carol) });
    expect(ok.statusCode).toBe(200);
    const denied = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/overview`, headers: headers(carol) });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().required).toBe('analytics:read');
  });
});

describe('products', () => {
  let productId: string;

  it('validates input', async () => {
    const res = await t.app.inject({
      method: 'POST', url: `/v1/stores/${aliceStore}/products`, headers: headers(alice), payload: { title: 'X', priceCents: -5 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates, lists, updates and deletes with audit entries', async () => {
    const created = await t.app.inject({
      method: 'POST', url: `/v1/stores/${aliceStore}/products`, headers: headers(alice),
      payload: { title: 'Canvas Tote Bag', priceCents: 2500, sku: 'TOTE-1', quantity: 12, status: 'active' },
    });
    expect(created.statusCode).toBe(201);
    productId = created.json().id;
    expect(created.json().handle).toBe('canvas-tote-bag');

    const list = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/products?q=tote`, headers: headers(alice) });
    expect(list.json().items).toMatchObject([{ title: 'Canvas Tote Bag', price_cents: 2500, inventory: 12 }]);

    const patch = await t.app.inject({
      method: 'PATCH', url: `/v1/stores/${aliceStore}/products/${productId}`, headers: headers(alice),
      payload: { title: 'Canvas Tote', priceCents: 2800 },
    });
    expect(patch.statusCode).toBe(200);
    const detail = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/products/${productId}`, headers: headers(alice) });
    expect(detail.json().product.title).toBe('Canvas Tote');
    expect(Number(detail.json().variants[0].price_cents)).toBe(2800);

    const dup = await t.app.inject({
      method: 'POST', url: `/v1/stores/${aliceStore}/products`, headers: headers(alice),
      payload: { title: 'Another', priceCents: 100, sku: 'TOTE-1' },
    });
    expect(dup.statusCode).toBe(409);

    const del = await t.app.inject({ method: 'DELETE', url: `/v1/stores/${aliceStore}/products/${productId}`, headers: headers(alice) });
    expect(del.statusCode).toBe(204);

    const actions = await t.db.selectFrom('audit_logs').select('action').where('store_id', '=', aliceStore).execute();
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['store.created', 'product.created', 'product.updated', 'product.deleted']));
  });

  it('cannot read or modify another store\'s product', async () => {
    const bobStore = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(bob), payload: { name: 'Bob Shop' } })).json().id;
    const created = await t.app.inject({
      method: 'POST', url: `/v1/stores/${aliceStore}/products`, headers: headers(alice), payload: { title: 'Secret', priceCents: 1 },
    });
    const id = created.json().id;
    const read = await t.app.inject({ method: 'GET', url: `/v1/stores/${bobStore}/products/${id}`, headers: headers(bob) });
    expect(read.statusCode).toBe(404);
    const del = await t.app.inject({ method: 'DELETE', url: `/v1/stores/${bobStore}/products/${id}`, headers: headers(bob) });
    expect(del.statusCode).toBe(404);
  });
});

describe('overview analytics', () => {
  it('reports zeros and null conversion when no data exists (nothing fabricated)', async () => {
    const res = await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/overview`, headers: headers(alice) });
    const body = res.json();
    expect(body.metrics.totalSales.value).toBe(0);
    expect(body.metrics.conversionRate.value).toBeNull();
    expect(body.recentOrders).toEqual([]);
    expect(body.series).toHaveLength(30);
    expect(body.setupChecklist.find((c: { key: string }) => c.key === 'add_products').done).toBe(true);
    expect(body.setupChecklist.find((c: { key: string }) => c.key === 'connect_payments').done).toBe(false);
  });

  it('computes figures from real orders and events, counting only paid orders', async () => {
    const insertOrder = async (n: number, total: number, payment: string) => {
      const o = await t.client.query<{ id: string }>(
        `insert into orders (store_id, order_number, email, currency, total_cents, payment_status)
         values ($1, $2, 'c@example.com', 'USD', $3, $4) returning id`,
        [aliceStore, n, total, payment],
      );
      await t.client.query(
        'insert into order_items (store_id, order_id, title, quantity, unit_price_cents) values ($1, $2, $3, 1, $4)',
        [aliceStore, o.rows[0]!.id, 'Widget', total],
      );
    };
    await insertOrder(1, 5000, 'paid');
    await insertOrder(2, 3000, 'paid');
    await insertOrder(3, 9999, 'pending');
    for (const s of ['a', 'b', 'c', 'd']) {
      await t.client.query("insert into analytics_events (store_id, type, session_id) values ($1, 'page_view', $2)", [aliceStore, s]);
    }
    const body = (await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/overview`, headers: headers(alice) })).json();
    expect(body.metrics.totalSales.value).toBe(8000);
    expect(body.metrics.orders.value).toBe(2);
    expect(body.metrics.visitors.value).toBe(4);
    expect(body.metrics.conversionRate.value).toBe(50);
    expect(body.topProducts).toEqual([{ title: 'Widget', revenue: 8000, units: 2 }]);
    expect(body.recentOrders).toHaveLength(3);
    expect(body.series.reduce((s: number, p: { sales: number }) => s + p.sales, 0)).toBe(8000);
  });
});

describe('row level security (direct Supabase client access)', () => {
  it('isolates tenant rows between users', async () => {
    const aliceRows = await t.asUser<{ n: string }>(alice, 'select count(*)::text as n from orders');
    const bobRows = await t.asUser<{ n: string }>(bob, 'select count(*)::text as n from orders');
    expect(Number(aliceRows[0]!.n)).toBe(3);
    expect(Number(bobRows[0]!.n)).toBe(0);
    const bobStores = await t.asUser<{ name: string }>(bob, 'select name from stores');
    expect(bobStores.map((s) => s.name)).toEqual(['Bob Shop']);
  });

  describe('theme catalogue', () => {
    it('launches with Pretty N Pink and keeps archived designs private', async () => {
      const response = await t.app.inject({ method: 'GET', url: '/public/themes' });
      expect(response.json()).toMatchObject({ total: 1, items: [{ slug: 'fashion-snapshop', price_cents: 0 }] });
      expect((await t.app.inject({ method: 'GET', url: '/public/themes/origin' })).statusCode).toBe(404);
      expect(await t.asUser(alice, 'select slug from themes')).toEqual([{ slug: 'fashion-snapshop' }]);
    });

    it('stores current prices and exposes published themes without exposing drafts', async () => {
      // Exercise the full historical inventory without changing launch migrations.
      await t.client.query("update themes set status='published', published_at=now() where status='planned' and demo_path is not null");
      const themes = await t.client.query<{ slug: string; price_cents: number; status: string; currency: string }>(
        "select slug, price_cents, status, currency from themes where status = 'published' order by price_cents, slug",
      );
      expect(themes.rows).toHaveLength(42);
      expect(themes.rows.filter((theme) => theme.price_cents === 0).map((theme) => theme.slug).sort())
        .toEqual(['active', 'bloom', 'craft', 'fashion-snapshop', 'freshmart', 'frozenyogurtshop', 'glow', 'gymlife', 'hyperion', 'logistica', 'luxe', 'luxious', 'mode', 'origin', 'pixel', 'sarab', 'tailstore', 'urban']);
      expect(Object.fromEntries(themes.rows.filter((theme) => theme.price_cents > 0).map((theme) => [theme.slug, theme.price_cents])))
        .toEqual({
          techline: 8900, haven: 8900,
          vogue: 12900,
          monochrome: 9900, skinlab: 11900, sneakerhead: 11900, electron: 14900, casa: 13900,
          velocity: 22900, aurelia: 15900, nexus: 9900, noir: 16900, impact: 10900, atelier: 12900,
          dynasty: 14900, obsession: 18900, infinity: 14900,
          'atelier-beauty': 12900, paperform: 8900, freshmarket: 6900,
          kaira: 12900, furni: 9900, electro: 14900, stylish: 11900,
        });
      expect(themes.rows.every((theme) => theme.currency === 'USD')).toBe(true);
      expect(themes.rows.every((theme) => theme.status === 'published')).toBe(true);
      const list = (await t.app.inject({ method: 'GET', url: '/public/themes?limit=48' })).json();
      expect(list.total).toBe(42);
      expect(list.items).toHaveLength(42);
      for (const item of list.items as { slug: string; status: string; demo_path: string; preview_image: string }[]) {
        expect(item.status).toBe('published');
        expect(item.demo_path).toBe(`/theme-demos/${item.slug}`);
        expect(item.preview_image === null || item.preview_image.endsWith('-preview.png')).toBe(true);
      }
      expect((await t.app.inject({ method: 'GET', url: '/public/themes/origin' })).statusCode).toBe(200);
      await t.client.query("insert into themes (slug, name, price_cents) values ('fixture-planned', 'Planned fixture', 2500)");
      expect((await t.app.inject({ method: 'GET', url: '/public/themes/fixture-planned' })).statusCode).toBe(404);
      expect(await t.asUser(alice, 'select id from themes')).toHaveLength(42);
    });

    it('filters, sorts and paginates published records while protecting drafts and writes', async () => {
      await t.client.query("update themes set status='published', published_at=now() where status='planned' and demo_path is not null");
      const fixtures = await t.client.query<{ id: string; slug: string }>(`
        insert into themes (slug, name, description, price_cents, design_style, status, published_at)
        values
          ('fixture-free', 'Fixture 100% Free', 'Minimal fashion', 0, 'Minimal', 'published', '2026-01-01'),
          ('fixture-mid', 'Fixture Mid', 'Fashion design', 2025, 'Minimal', 'published', '2026-01-02'),
          ('fixture-high', 'Fixture High', 'Tech design', 9900, 'Bold', 'published', '2026-01-03')
        returning id, slug
      `);
      const bySlug = Object.fromEntries(fixtures.rows.map((row) => [row.slug, row.id]));
      await t.client.query(`
        insert into theme_category_assignments (theme_id, category_slug) values
          ($1, 'fashion-apparel'), ($2, 'fashion-apparel'), ($3, 'electronics-technology')`,
      [bySlug['fixture-free'], bySlug['fixture-mid'], bySlug['fixture-high']]);
      await t.client.query("insert into theme_features (slug, name) values ('fixture-feature', 'Fixture feature')");
      await t.client.query("insert into theme_feature_assignments (theme_id, feature_slug) values ($1, 'fixture-feature')", [bySlug['fixture-mid']]);
      const list = async (query: string) => (await t.app.inject({ method: 'GET', url: `/public/themes?${query}` })).json();

      expect((await list('tier=free&q=fixture')).items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-free']);
      expect((await list('tier=premium&maxPrice=20.25&q=fixture')).items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-mid']);
      expect((await list('category=fashion-apparel&style=Minimal&feature=fixture-feature')).items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-mid']);
      expect((await list('q=%25')).items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-free']);
      const first = await list('sort=price_desc&limit=2&q=fixture');
      expect(first.items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-high', 'fixture-mid']);
      expect(first.total).toBe(3);
      expect(first.hasMore).toBe(true);
      const second = await list('sort=price_desc&limit=2&offset=2&q=fixture');
      expect(second.items.map((item: { slug: string }) => item.slug)).toEqual(['fixture-free']);
      expect(second.hasMore).toBe(false);
      expect((await t.app.inject({ method: 'GET', url: '/public/themes?minPrice=30&maxPrice=20' })).statusCode).toBe(400);
      expect((await t.app.inject({ method: 'GET', url: '/public/themes?sort=popular' })).statusCode).toBe(400);
      const detail = await t.app.inject({ method: 'GET', url: '/public/themes/fixture-mid' });
      expect(detail.json()).toMatchObject({
        theme: { slug: 'fixture-mid', price_cents: 2025, currency: 'USD' },
        categories: [{ slug: 'fashion-apparel' }], features: [{ slug: 'fixture-feature' }],
      });
      const filters = (await t.app.inject({ method: 'GET', url: '/public/themes/filters' })).json();
      const assigned = await t.client.query<{ category_slug: string }>(
        "select distinct a.category_slug from theme_category_assignments a join themes t on a.theme_id=t.id where t.status in ('published','preview') order by a.category_slug",
      );
      expect(filters.categories.map((category: { slug: string }) => category.slug).sort())
        .toEqual(assigned.rows.map((row) => row.category_slug));
      expect(filters.features).toEqual(expect.arrayContaining([{ slug: 'fixture-feature', name: 'Fixture feature' }]));
      expect(filters.styles).toEqual(expect.arrayContaining(['Bold', 'Minimal']));
      expect(await t.asUser(alice, 'select id from themes')).toHaveLength(45);
      expect(await t.asUser(alice, `update themes set price_cents = 1 where id = '${bySlug['fixture-mid']}' returning id`)).toHaveLength(0);
      await t.client.exec('set role anon');
      try {
        expect((await t.client.query('select id from themes')).rows).toHaveLength(45);
        expect((await t.client.query('select theme_id from theme_category_assignments')).rows).toHaveLength(45);
      } finally {
        await t.client.exec('reset role');
      }
    });
  });

  describe('analytics reports', () => {
    it('reports real orders by currency and status without mixing tenants or refunding estimates', async () => {
      const reportStore = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(alice),
        payload: { name: 'Report Store' } })).json().id;
      const url = `/v1/stores/${reportStore}/analytics`;
      const empty = await t.app.inject({ method: 'GET', url, headers: headers(alice) });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({ sales: [], paymentStatuses: [] });
      await t.client.query(`
        insert into orders (store_id, order_number, currency, total_cents, payment_status, status, placed_at)
        values
          ($1, 1, 'USD', 1000, 'paid', 'open', now() - interval '1 day'),
          ($1, 2, 'USD', 600, 'partially_refunded', 'open', now() - interval '2 days'),
          ($1, 3, 'EUR', 3000, 'paid', 'closed', now() - interval '3 days'),
          ($1, 4, 'USD', 9999, 'pending', 'open', now() - interval '1 day'),
          ($1, 5, 'USD', 8888, 'paid', 'cancelled', now() - interval '1 day'),
          ($1, 6, 'USD', 7777, 'paid', 'open', now() - interval '31 days'),
          ($1, 7, 'USD', 6666, 'paid', 'open', now() + interval '1 day')
      `, [reportStore]);
      const report = await t.app.inject({ method: 'GET', url: `${url}?days=30`, headers: headers(alice) });
      expect(report.statusCode).toBe(200);
      expect(report.json().sales).toEqual([
        { currency: 'EUR', paidOrders: 1, partiallyRefundedOrders: 0, orderValueCents: 3000 },
        { currency: 'USD', paidOrders: 2, partiallyRefundedOrders: 1, orderValueCents: 1600 },
      ]);
      expect(report.json().paymentStatuses).toEqual([
        { status: 'paid', count: 3 }, { status: 'partially_refunded', count: 1 }, { status: 'pending', count: 1 },
      ]);
      expect((await t.app.inject({ method: 'GET', url: `${url}?days=1`, headers: headers(alice) })).json().sales).toEqual([]);
      expect((await t.app.inject({ method: 'GET', url: `${url}?days=366`, headers: headers(alice) })).statusCode).toBe(400);
      expect((await t.app.inject({ method: 'GET', url, headers: headers(bob) })).statusCode).toBe(404);
      expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/analytics`, headers: headers(carol) })).statusCode).toBe(403);
    });

    describe('marketing drafts and preferences', () => {
      it('manages store-scoped drafts without enabling sending or exposing customer data', async () => {
        const newStore = await t.app.inject({ method: 'POST', url: '/v1/stores', headers: headers(alice), payload: { name: 'Marketing Store' } });
        const storeId = newStore.json().id;
        const path = `/v1/stores/${storeId}/campaigns`;
        const created = await t.app.inject({ method: 'POST', url: path, headers: headers(alice),
          payload: { name: 'News', subject: 'Hello', body: 'First draft' } });
        expect(created.statusCode).toBe(201);
        const id = created.json().id;
        expect((await t.app.inject({ method: 'POST', url: path, headers: headers(alice),
          payload: { name: ' ', subject: 'Hello', body: '' } })).statusCode).toBe(400);
        const otherStore = (await t.app.inject({ method: 'GET', url: '/v1/me', headers: headers(bob) })).json().stores[0].id;
        expect((await t.app.inject({ method: 'PUT', url: `/v1/stores/${otherStore}/campaigns/${id}`, headers: headers(bob),
          payload: { name: 'Wrong', subject: 'Wrong', body: '' } })).statusCode).toBe(404);
        expect((await t.app.inject({ method: 'GET', url: path, headers: headers(bob) })).statusCode).toBe(404);
        const role = await t.app.inject({ method: 'POST', url: `/v1/stores/${storeId}/roles`, headers: headers(alice),
          payload: { name: 'Marketing only', permissions: ['marketing:write'] } });
        expect(role.statusCode).toBe(201);
        await t.client.query('insert into store_memberships (store_id, user_id, role_id) values ($1, $2, $3)', [storeId, carol, role.json().id]);
        expect((await t.app.inject({ method: 'GET', url: path, headers: headers(carol) })).statusCode).toBe(200);
        expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${storeId}/customers?marketing=subscribed`, headers: headers(carol) })).statusCode).toBe(403);
        expect(await t.asUser(bob, `select id from marketing_campaigns where id = '${id}'`)).toHaveLength(0);
        expect(await t.asUser(alice, `update marketing_campaigns set name = 'bypass' where id = '${id}' returning id`)).toHaveLength(0);
        expect((await t.app.inject({ method: 'PUT', url: `${path}/${id}`, headers: headers(alice),
          payload: { name: 'Updated', subject: 'Hi again', body: 'Changed' } })).statusCode).toBe(200);
        expect((await t.app.inject({ method: 'GET', url: path, headers: headers(alice) })).json().items)
          .toMatchObject([{ id, name: 'Updated', subject: 'Hi again', body: 'Changed' }]);
        const send = await t.app.inject({ method: 'POST', url: `${path}/${id}/send`, headers: headers(alice) });
        expect(send.statusCode).toBe(409);
        expect(send.json()).toEqual({ error: 'email_provider_not_connected' });
        expect((await t.app.inject({ method: 'DELETE', url: `${path}/${id}`, headers: headers(alice) })).statusCode).toBe(204);
        expect((await t.app.inject({ method: 'GET', url: path, headers: headers(alice) })).json().items).toEqual([]);
        const logs = await t.db.selectFrom('audit_logs').select('action').where('store_id', '=', storeId).execute();
        expect(logs.map((row) => row.action)).toEqual(expect.arrayContaining(['campaign.created', 'campaign.updated', 'campaign.deleted']));
      });

      it('filters stored preferences and permits authorized changes without crossing stores', async () => {
        const customer = await t.app.inject({ method: 'POST', url: `/v1/stores/${aliceStore}/customers`, headers: headers(alice),
          payload: { email: 'optin@example.com', acceptsMarketing: true } });
        expect(customer.statusCode).toBe(201);
        const id = customer.json().id;
        const path = `/v1/stores/${aliceStore}/customers`;
        expect((await t.app.inject({ method: 'GET', url: `${path}?marketing=subscribed`, headers: headers(alice) })).json().items)
          .toEqual(expect.arrayContaining([expect.objectContaining({ id, accepts_marketing: true })]));
        expect((await t.app.inject({ method: 'PATCH', url: `${path}/${id}/marketing-consent`, headers: headers(bob),
          payload: { acceptsMarketing: false } })).statusCode).toBe(404);
        expect((await t.app.inject({ method: 'PATCH', url: `${path}/${id}/marketing-consent`, headers: headers(alice),
          payload: { acceptsMarketing: 'false' } })).statusCode).toBe(400);
        expect((await t.app.inject({ method: 'PATCH', url: `${path}/${id}/marketing-consent`, headers: headers(alice),
          payload: { acceptsMarketing: false } })).statusCode).toBe(200);
        expect((await t.app.inject({ method: 'GET', url: `${path}?marketing=subscribed`, headers: headers(alice) })).json().items)
          .not.toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
        expect((await t.app.inject({ method: 'GET', url: `${path}?marketing=unsubscribed`, headers: headers(alice) })).json().items)
          .toEqual(expect.arrayContaining([expect.objectContaining({ id, accepts_marketing: false })]));
        const logs = await t.db.selectFrom('audit_logs').select('action').where('entity_id', '=', id).execute();
        expect(logs.map((row) => row.action)).toContain('customer.marketing_consent_updated');
      });
    });
  });

  it('applies role permissions (staff cannot read analytics events or audit logs)', async () => {
    expect(await t.asUser(carol, 'select 1 from analytics_events')).toHaveLength(0);
    expect(await t.asUser(carol, 'select 1 from audit_logs')).toHaveLength(0);
    expect((await t.asUser(alice, 'select 1 from audit_logs')).length).toBeGreaterThan(0);
  });

  it('blocks cross-tenant writes and privilege escalation', async () => {
    await expect(
      t.asUser(bob, `insert into products (store_id, title, handle) values ('${aliceStore}', 'Hack', 'hack')`),
    ).rejects.toThrow();
    const updated = await t.asUser(bob, `update profiles set is_platform_admin = true where id = '${bob}' returning id`).catch(() => []);
    expect(updated).toHaveLength(0);
    await expect(t.asUser(bob, `select app.create_store_for_user('${bob}', 'x', 'xxx')`)).rejects.toThrow();
  });
});
