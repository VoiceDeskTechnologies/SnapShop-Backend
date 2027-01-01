import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers.js';

let t: Awaited<ReturnType<typeof createTestDb>>;
let alice: string; let bob: string; let storeId: string;
const auth = (id: string) => ({ authorization: `Bearer ${id}` });

beforeAll(async () => {
  t = await createTestDb(); alice = await t.addUser('editor-alice@example.com'); bob = await t.addUser('editor-bob@example.com');
  storeId = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(alice), payload: { name: 'Editor Test Store' } })).json().id;
}, 60_000);
afterAll(async () => { await t.app.close(); await t.db.destroy(); });

describe('theme editor configuration and revisions', () => {
  it('commits settings with the layout, rejects an invalid bundle and restores both together', async () => {
    const headers = auth(alice);
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Atomic Draft' } });
    const base = '/v1/stores/' + created.json().id;
    const design = { theme: 'fashion-snapshop', layout: 'modern-boutique' };
    expect((await t.app.inject({ method: 'PUT', url: base + '/storefront/design', headers, payload: design })).statusCode).toBe(200);
    const url = base + '/theme-editor/config';
    const { config, version } = (await t.app.inject({ method: 'GET', url, headers })).json();
    config.settings = {
      editorSettingsVersion: 1, design, headline: 'Ignored by the settings projection',
      catalogFilters: { layout: 'inline', filters: ['price'], showSort: true },
      cartSettings: {
        mode: 'drawer', drawerPosition: 'right', openAnimation: 'slide', overlay: true, autoOpenAfterAdd: true,
        continueShopping: true, showDiscountField: true, showShippingEstimate: false, showFreeShippingProgress: false,
        showRecommendations: true, showQuantityControls: true, checkoutButtonStyle: 'primary',
      },
      appearance: {
        headingFont: 'serif', bodyFont: 'sans', bodySize: 15, headingScale: 100, textColor: '#121212',
        backgroundColor: '#ffffff', accentColor: '#ffa07a', buttonTextColor: '#222222', buttonStyle: 'solid',
        buttonRadius: 4, headerLayout: 'logo-left', headerHeight: 70, headerBorder: true,
        showSearch: true, showBag: true, showAccount: true,
      },
    };
    config.templates.home = { sections: [{ id: 'intro', type: 'rich-text', settings: { heading: 'Original' } }] };
    const save = (expectedVersion: number) => t.app.inject({ method: 'PUT', url, headers, payload: { config, expectedVersion } });
    const draft = async () => (await t.app.inject({ method: 'GET', url: base + '/storefront', headers })).json().draft;
    const saved = await save(version);
    expect(saved.statusCode).toBe(200);
    const original = await draft();
    expect(original).toMatchObject({ appearance: { bodySize: 15 }, cartSettings: { mode: 'drawer' }, catalogFilters: { layout: 'inline' } });
    expect(original.headline).not.toBe(config.settings.headline);
    config.templates.home.sections[0].settings.heading = 'Changed';
    config.settings.cartSettings.mode = 'page';
    config.settings.appearance.bodySize = 99;
    expect((await save(saved.json().version)).statusCode).toBe(400);
    expect(await draft()).toEqual(original);
    config.settings.appearance.bodySize = 17;
    expect((await save(saved.json().version)).statusCode).toBe(200);
    const revisions = base + '/theme-editor/revisions';
    const { items } = (await t.app.inject({ method: 'GET', url: revisions, headers })).json();
    expect(items).toHaveLength(2);
    const restored = await t.app.inject({ method: 'POST', url: revisions + '/' + items[1].id + '/restore', headers, payload: {} });
    expect(restored.statusCode).toBe(200);
    expect(await draft()).toEqual(original);
  });

  it('publishes mobile grid and visibility choices only after the merchant publishes', async () => {
    const headers = auth(alice);
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Responsive Layout' } });
    const base = `/v1/stores/${created.json().id}`;
    const url = `${base}/theme-editor/config`;
    const publicUrl = '/public/stores/responsive-layout';
    const { config, version } = (await t.app.inject({ method: 'GET', url, headers })).json();
    const asset = await t.client.query<{ id: string }>(`insert into storefront_media_assets
      (store_id, usage, media_type, object_key, file_name, content_type, size_bytes, status)
      values ($1, 'section', 'image', 'test/library.png', 'library.png', 'image/png', 100, 'ready') returning id`, [created.json().id]);
    config.sectionGroups.merchantLibrary = { sections: [{ id: 'library-1', type: 'image-text', name: 'Private design',
      enabled: true, settings: { imageUrl: '/online-store/editor/media/' + asset.rows[0]!.id }, blocks: [] }] };
    const settings = { showOnTablet: false, showOnMobile: true, swipeOnMobile: false, element_heading_mobile_size: 27 };
    config.templates.home = { name: 'Home page', sections: [
      { id: 'cards', type: 'featured-products', enabled: true, settings, blocks: [] },
    ] };
    const extra = { id: 'offer', type: 'rich-text', enabled: true, settings: { heading: 'Your order' }, blocks: [] };
    for (const key of ['product:before', 'collection:after', 'cart:before']) {
      config.templates[key] = { sections: [extra] };
    }
    config.templates['layout:search:before'] = { sections: [extra] };
    config.templates['layout:missing:after'] = { sections: [extra] };
    config.settings.pagePresentation = {
      'layout:search': { scheme: 'preset:midnight-plum', width: 'narrow', intro: 'Find your next favourite' },
    };
    const malformedLayout = structuredClone(config);
    malformedLayout.templates['layout:search:before'].sections[0].type = 'header';
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: { expectedVersion: version, config: malformedLayout } })).statusCode).toBe(400);
    const invalid = structuredClone(config);
    invalid.templates['cart:before'].sections[0].type = 'header';
    expect((await t.app.inject({ method: 'PUT', url, headers, payload: { expectedVersion: version, config: invalid } })).statusCode).toBe(400);
    const saved = await t.app.inject({ method: 'PUT', url, headers, payload: { expectedVersion: version, config } });
    expect(saved.statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
    const publish = (expectedVersion: number) => t.app.inject({ method: 'POST', url: `${base}/storefront/publish`, headers, payload: { expectedVersion } });
    expect((await publish(version)).statusCode).toBe(409);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).statusCode).toBe(404);
    expect((await publish(saved.json().version)).json()).toEqual({ ok: true, version: 2 });
    const published = await t.app.inject({ method: 'GET', url: publicUrl });
    expect(published.body).not.toContain('Private design');
    expect((await t.client.query('select id from storefront_media_assets where id=$1', [asset.rows[0]!.id])).rows).toHaveLength(1);
    expect(published.json().theme.sections).toMatchObject([{ id: 'cards', settings }]);
    expect(published.json().theme.pageLayouts).toMatchObject({
      'layout:search:before': [extra], 'layout:missing:after': [extra],
    });
    expect(published.json().theme.pagePresentation).toEqual(config.settings.pagePresentation);
    expect(published.json().theme.commerceSections).toMatchObject({
      'product:before': [extra], 'collection:after': [extra], 'cart:before': [extra], 'cart:after': [],
    });
  });

  it('validates and publishes a native product tree with stable instance IDs', async () => {
    const headers = auth(alice);
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Native Product Tree' } });
    const base = '/v1/stores/' + created.json().id;
    const url = base + '/theme-editor/config';
    const { config, version } = (await t.app.inject({ method: 'GET', url, headers })).json();
    const tree = {
      order: ['main-product', 'related-1'],
      sections: {
        'main-product': { type: 'product-information', settings: { mediaWidth: '65' }, block_order: ['media-1', 'variant-1'],
          blocks: { 'media-1': { type: 'gallery', settings: {} }, 'variant-1': { type: 'options', settings: { mode: 'pills', swatches: 'color' } } } },
        'related-1': { type: 'recommendations', disabled: true, settings: { columns: 3 }, blocks: {}, block_order: [] },
      },
    };
    config.settings.pagePresentation = { product: { productTemplate: tree } };
    const save = () => t.app.inject({ method: 'PUT', url, headers, payload: { config, expectedVersion: version } });
    tree.sections['main-product'].block_order.push('unknown-block');
    expect((await save()).statusCode).toBe(400);
    tree.sections['main-product'].block_order.pop();
    const saved = await save();
    expect(saved.statusCode).toBe(200);
    const result = await t.app.inject({ method: 'POST', url: base + '/storefront/publish', headers, payload: { expectedVersion: saved.json().version } });
    expect(result.statusCode).toBe(200);
    const published = await t.app.inject({ method: 'GET', url: '/public/stores/native-product-tree' });
    expect(published.json().theme.pagePresentation.product).toEqual({ productTemplate: tree });
  });

  it('publishes custom templates and only exposes the Wishlist launcher for an active installation', async () => {
    const headers = auth(alice);
    const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Theme Extensions' } });
    const base = '/v1/stores/' + created.json().id;
    const url = base + '/theme-editor/config';
    const catalog = await t.app.inject({ method: 'GET', url: base + '/apps/wishlist', headers });
    const install = await t.app.inject({ method: 'POST', url: base + '/apps/wishlist/install', headers,
      payload: { permissions: catalog.json().app.permissions, permissionApproval: true } });
    expect(install.statusCode).toBe(201);

    const response = await t.app.inject({ method: 'GET', url, headers });
    const { config, version, storefrontApps } = response.json();
    expect(storefrontApps).toEqual(['wishlist']);
    config.settings.themeStudio = {
      templates: [{ id: 'editorial', name: 'Editorial', type: 'product' }],
      assignments: { product: { 'blue-coat': 'editorial' } },
      translations: { fr: { quickAdd: 'Ajout rapide' } },
    };
    config.templates['product:custom:editorial:before'] = { sections: [{ id: 'intro', type: 'rich-text', settings: { heading: 'Editorial' } }] };
    config.appEmbeds = [{ id: 'wishlist', appId: 'wishlist', enabled: true }];
    const saved = await t.app.inject({ method: 'PUT', url, headers, payload: { expectedVersion: version, config } });
    expect(saved.statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: base + '/storefront/publish', headers, payload: { expectedVersion: saved.json().version } })).statusCode).toBe(200);

    const publicUrl = '/public/stores/theme-extensions';
    const published = await t.app.inject({ method: 'GET', url: publicUrl });
    expect(published.json().theme).toMatchObject({
      wishlistEmbed: true, wishlistAvailable: true, themeStudio: config.settings.themeStudio,
      commerceSections: { 'product:custom:editorial:before': [{ id: 'intro' }] },
    });
    expect((await t.app.inject({ method: 'DELETE', url: base + '/apps/installations/' + install.json().installation.id, headers })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'GET', url: publicUrl })).json().theme).toMatchObject({ wishlistEmbed: false, wishlistAvailable: false });
  });

  it('saves versioned drafts, rejects stale writes, restores a revision and isolates stores', async () => {
    const configUrl = `/v1/stores/${storeId}/theme-editor/config`;
    const initial = await t.app.inject({ method: 'GET', url: configUrl, headers: auth(alice) });
    expect(initial.statusCode).toBe(200);
    const editor = initial.json();
    const config = structuredClone(editor.config);
    config.templates.home ??= { name: 'Home page', sections: [] };
    config.templates.home.sections.push({ id: 'hero-test', type: 'hero', enabled: true, settings: { heading: 'First saved heading' }, blocks: [] });
    const saved = await t.app.inject({ method: 'PUT', url: configUrl, headers: auth(alice), payload: { expectedVersion: editor.version, config } });
    expect(saved.statusCode).toBe(200); expect(saved.json().version).toBe(1);
    expect((await t.app.inject({ method: 'PUT', url: configUrl, headers: auth(alice), payload: { expectedVersion: 0, config } })).statusCode).toBe(409);

    const second = structuredClone(config); second.templates.home.sections[0].settings.heading = 'Second saved heading';
    expect((await t.app.inject({ method: 'PUT', url: configUrl, headers: auth(alice), payload: { expectedVersion: 1, config: second } })).statusCode).toBe(200);
    const revisions = await t.app.inject({ method: 'GET', url: `/v1/stores/${storeId}/theme-editor/revisions`, headers: auth(alice) });
    expect(revisions.json().items).toHaveLength(2);
    const restore = await t.app.inject({ method: 'POST', url: `/v1/stores/${storeId}/theme-editor/revisions/${revisions.json().items[1].id}/restore`, headers: auth(alice), payload: {} });
    expect(restore.statusCode).toBe(200); expect(restore.json().version).toBe(3);
    expect((await t.app.inject({ method: 'GET', url: configUrl, headers: auth(alice) })).json().config.templates.home.sections[0].settings.heading).toBe('First saved heading');
    expect((await t.app.inject({ method: 'GET', url: configUrl, headers: auth(bob) })).statusCode).toBe(404);
  });
});
