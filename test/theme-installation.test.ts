import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers.js';

let t: Awaited<ReturnType<typeof createTestDb>>;
let alice: string;
let bob: string;
let staff: string;
let aliceStore: string;
let bobStore: string;
const auth = (id: string) => ({ authorization: `Bearer ${id}` });
const defaults = { settings: { accent: '#123456' }, pages: { home: [{ type: 'hero', image: null }] } };

async function recordThemePurchase(storeId: string, themeSlug: string) {
  const theme = await t.client.query<{ id: string; price_cents: number }>('select id, price_cents from themes where slug = $1', [themeSlug]);
  const selected = theme.rows[0]!;
  const transaction = await t.client.query<{ id: string }>(`
    insert into paypal_transactions (purpose, store_id, theme_id, paypal_order_id, currency, amount_cents, status)
    values ('theme_purchase', $1, $2, $3, 'USD', $4, 'captured') returning id`,
  [storeId, selected.id, `test-${storeId}-${themeSlug}`, selected.price_cents]);
  await t.client.query('insert into store_theme_purchases (store_id, theme_id, transaction_id) values ($1, $2, $3)',
    [storeId, selected.id, transaction.rows[0]!.id]);
}

beforeAll(async () => {
  t = await createTestDb();
  // Republish archived designs only inside this isolated compatibility suite.
  await t.client.query(`update themes set status='published', published_at=now()
    where slug in ('velocity','luxious','atelier-beauty','techline','paperform','haven','freshmarket')`);
  alice = await t.addUser('theme-alice@example.com');
  bob = await t.addUser('theme-bob@example.com');
  staff = await t.addUser('theme-staff@example.com');
  aliceStore = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(alice), payload: { name: 'Theme Alice' } })).json().id;
  bobStore = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(bob), payload: { name: 'Theme Bob' } })).json().id;
  await t.client.query(`
    insert into store_memberships (store_id, user_id, role_id)
    select $1, $2, id from roles where name = 'Staff' and store_id is null`, [aliceStore, staff]);
  await t.client.query(`
    insert into themes (slug, name, description, price_cents, status, published_at, version, installation_defaults)
    values ('fixture-installable', 'Fixture', 'Test fixture', 0, 'published', now(), '1.0', $1::jsonb),
           ('fixture-paid', 'Paid fixture', 'Test fixture', 100, 'published', now(), '1.0', $1::jsonb),
           ('fixture-no-runtime', 'Unready fixture', 'Test fixture', 0, 'published', now(), '1.0', null)
  `, [JSON.stringify(defaults)]);
}, 60_000);

afterAll(async () => { await t.app.close(); await t.db.destroy(); });

describe('theme installation foundation', () => {
  it('exposes the supplied published theme catalog and preserves the existing automotive Velocity', async () => {
    const result = await t.client.query<{ slug: string; name: string; price_cents: number; status: string }>(
      "select slug, name, price_cents, status from themes where slug in ('velocity', 'luxious', 'atelier-beauty') order by slug",
    );
    expect(result.rows).toEqual([
      { slug: 'atelier-beauty', name: 'Atelier Beauty', price_cents: 12900, status: 'published' },
      { slug: 'luxious', name: 'Luxious', price_cents: 0, status: 'published' },
      { slug: 'velocity', name: 'Velocity', price_cents: 22900, status: 'published' },
    ]);
    for (const slug of ['luxious', 'atelier-beauty']) {
      expect((await t.app.inject({ method: 'GET', url: `/public/themes/${slug}` })).statusCode).toBe(200);
    }
  });

  it('isolates installations, preserves commerce and storefront data, and does not reset an existing installation', async () => {
    const product = await t.app.inject({ method: 'POST', url: `/v1/stores/${aliceStore}/products`, headers: auth(alice),
      payload: { title: 'Real item', priceCents: 2500, status: 'active', quantity: 3 } });
    expect(product.statusCode).toBe(201);
    const before = (await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/storefront`, headers: auth(alice) })).json();
    const path = `/v1/stores/${aliceStore}/theme-installations`;
    expect((await t.app.inject({ method: 'POST', url: `${path}/fixture-installable`, headers: auth(bob) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `${path}/fixture-installable`, headers: auth(staff) })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(staff) })).statusCode).toBe(403);
    const installed = await t.app.inject({ method: 'POST', url: `${path}/fixture-installable`, headers: auth(alice),
      payload: { settings: { accent: 'attacker supplied' } } });
    expect(installed.statusCode).toBe(201);
    expect(installed.json()).toEqual({ status: 'installed' });
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(alice) })).json().items[0])
      .toMatchObject({ slug: 'fixture-installable', theme_version: '1.0', draft_config: defaults });
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${bobStore}/theme-installations`, headers: auth(bob) })).json().items).toEqual([]);
    expect(await t.asUser(bob, `select store_id from store_theme_installations where store_id = '${aliceStore}'`)).toHaveLength(0);
    expect(await t.asUser(alice, `update store_theme_installations set draft_config = '{}' where store_id = '${aliceStore}' returning store_id`)).toHaveLength(0);
    expect((await t.app.inject({ method: 'POST', url: `/v1/stores/${bobStore}/theme-installations/fixture-installable`, headers: auth(bob) })).statusCode).toBe(201);
    await t.client.query("update store_theme_installations set draft_config = '{\"settings\":{\"saved\":true},\"pages\":{}}'::jsonb where store_id = $1", [aliceStore]);
    expect((await t.app.inject({ method: 'POST', url: `${path}/fixture-installable`, headers: auth(alice) })).json()).toEqual({ status: 'already_installed' });
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(alice) })).json().items[0].draft_config.settings).toEqual({ saved: true });
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${bobStore}/theme-installations`, headers: auth(bob) })).json().items[0].draft_config).toEqual(defaults);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/storefront`, headers: auth(alice) })).json()).toEqual(before);
    expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${aliceStore}/products`, headers: auth(alice) })).json().items)
      .toMatchObject([{ title: 'Real item', inventory: 3 }]);
  });

  it('rejects unpaid, unready and invalid platform manifests without installing', async () => {
    const path = `/v1/stores/${aliceStore}/theme-installations`;
    const paid = await t.app.inject({ method: 'POST', url: `${path}/fixture-paid`, headers: auth(alice) });
    expect(paid.statusCode).toBe(409);
    expect(paid.json()).toEqual({ error: 'theme_purchase_unavailable' });
    expect((await t.app.inject({ method: 'POST', url: `${path}/fixture-no-runtime`, headers: auth(alice) })).statusCode).toBe(404);
    await t.client.query("update themes set installation_defaults = '{\"settings\":[],\"pages\":{}}'::jsonb where slug = 'fixture-no-runtime'");
    expect((await t.app.inject({ method: 'POST', url: `${path}/fixture-no-runtime`, headers: auth(alice) })).statusCode).toBe(500);
    expect((await t.app.inject({ method: 'GET', url: path, headers: auth(alice) })).json().items).toHaveLength(1);
  });

  it('installs free and purchased themes in a separate store draft and publishes independently', async () => {
    const first = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(alice), payload: { name: 'Fashion Test' } })).json().id;
    const second = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(bob), payload: { name: 'Beauty Test' } })).json().id;
    const firstBase = `/v1/stores/${first}/storefront`;
    const secondBase = `/v1/stores/${second}/storefront`;
    await recordThemePurchase(second, 'atelier-beauty');
    expect((await t.app.inject({ method: 'POST', url: `${firstBase}/publish`, headers: auth(alice) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PUT', url: `${firstBase}/design`, headers: auth(bob), payload: { theme: 'luxious' } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `${firstBase}/design`, headers: auth(alice), payload: { theme: 'luxious' } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PUT', url: `${secondBase}/design`, headers: auth(bob), payload: { theme: 'atelier-beauty' } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/public/stores/fashion-test' })).json().theme.design).toBeUndefined();
    expect((await t.app.inject({ method: 'GET', url: '/public/stores/beauty-test' })).statusCode).toBe(404);
    for (const [base, user, publicUrl, theme] of [
      [firstBase, alice, '/public/stores/fashion-test', 'luxious'],
      [secondBase, bob, '/public/stores/beauty-test', 'atelier-beauty'],
    ]) {
      expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(user!) })).statusCode).toBe(200);
      const published = (await t.app.inject({ method: 'GET', url: publicUrl! })).json();
      expect(published.theme.design).toEqual({ theme });
      expect(published.products).toEqual([]);
      expect(JSON.stringify(published)).not.toMatch(/unsplash|VLTY|THE BEAUTY EDIT|Cloud Milk Cleanser/i);
    }
    const aliceInstalls = (await t.app.inject({ method: 'GET', url: `/v1/stores/${first}/theme-installations`, headers: auth(alice) })).json().items;
    const bobInstalls = (await t.app.inject({ method: 'GET', url: `/v1/stores/${second}/theme-installations`, headers: auth(bob) })).json().items;
    expect(aliceInstalls.map((item: { slug: string }) => item.slug)).toEqual(['luxious']);
    expect(bobInstalls.map((item: { slug: string }) => item.slug)).toEqual(['atelier-beauty']);
    expect(JSON.stringify([aliceInstalls, bobInstalls])).not.toMatch(/unsplash|VLTY|THE BEAUTY EDIT|Cloud Milk Cleanser/i);
    await recordThemePurchase(first, 'atelier-beauty');
    expect((await t.app.inject({ method: 'PUT', url: `${firstBase}/design`, headers: auth(alice), payload: { theme: 'atelier-beauty' } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/public/stores/fashion-test' })).json().theme.design).toEqual({ theme: 'luxious' });
    expect((await t.app.inject({ method: 'GET', url: '/public/stores/beauty-test' })).json().theme.design).toEqual({ theme: 'atelier-beauty' });
  });

  it('registers all integrated themes as clean, tenant-scoped layouts using merchant-owned sections', async () => {
    const catalogue = await t.client.query<{ slug: string; version: string; category_slug: string }>(`
      select t.slug, t.version, a.category_slug from themes t
      join theme_category_assignments a on a.theme_id = t.id
      where t.slug in ('techline', 'paperform', 'haven', 'freshmarket') order by t.slug`);
    expect(catalogue.rows).toEqual([
      { slug: 'freshmarket', version: '1.0.0', category_slug: 'food-beverage' },
      { slug: 'haven', version: '1.0.0', category_slug: 'home-furniture' },
      { slug: 'paperform', version: '1.0.0', category_slug: 'digital-products' },
      { slug: 'techline', version: '1.0.0', category_slug: 'electronics-technology' },
    ]);
    for (const slug of ['techline', 'paperform', 'haven', 'freshmarket']) {
      expect((await t.app.inject({ method: 'GET', url: `/public/themes/${slug}` })).statusCode).toBe(200);
    }

    const storeId = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(alice), payload: { name: 'Integrated Theme Test' } })).json().id as string;
    const base = `/v1/stores/${storeId}/storefront`;
    const sections = [
      { id: 'header-1', type: 'header', enabled: true, settings: {} },
      { id: 'hero-1', type: 'hero', enabled: true, settings: { heading: 'Merchant headline', imageUrl: '' } },
      { id: 'categories-1', type: 'collection-list', enabled: true, settings: { heading: 'Shop categories', count: 5 } },
      { id: 'products-1', type: 'featured-products', enabled: true, settings: { heading: 'Featured products', count: 8, columns: 4 } },
      { id: 'footer-1', type: 'footer', enabled: true, settings: {} },
    ];
    for (const theme of ['techline', 'paperform', 'haven', 'freshmarket']) {
      await recordThemePurchase(storeId, theme);
      expect((await t.app.inject({ method: 'PUT', url: `${base}/design`, headers: auth(alice), payload: { theme, initialSections: sections } })).statusCode).toBe(200);
      const draft = (await t.app.inject({ method: 'GET', url: base, headers: auth(alice) })).json().draft;
      expect(draft.design).toEqual({ theme });
      expect(draft.sections).toEqual(sections);
      expect(JSON.stringify(draft)).not.toMatch(/unsplash|demo product|sample review/i);
      expect((await t.app.inject({ method: 'GET', url: `/v1/stores/${storeId}/theme-installations`, headers: auth(alice) })).json().items)
        .toContainEqual(expect.objectContaining({ slug: theme, theme_version: '1.0.0' }));
    }
    expect((await t.app.inject({ method: 'POST', url: `${base}/publish`, headers: auth(alice) })).statusCode).toBe(200);
    const live = (await t.app.inject({ method: 'GET', url: '/public/stores/integrated-theme-test' })).json();
    expect(live.theme.design).toEqual({ theme: 'freshmarket' });
    expect(live.products).toEqual([]);
    expect(JSON.stringify(live)).not.toMatch(/unsplash|demo product|sample review/i);
  });
});
