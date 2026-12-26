// Run with tsx after building the frontend. Uses only local Fastify, PGlite and Next.js.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createTestDb } from './helpers.js';

const chrome = process.env.CHROME_BIN;
if (!chrome) throw Error('Set CHROME_BIN before running the storefront smoke test.');
const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));
const t = await createTestDb();
const profile = await mkdtemp(join(tmpdir(), 'snapshop-browser-'));
const origin = 'http://127.0.0.1:31847';
let browser: ReturnType<typeof spawn> | undefined;
let next: ReturnType<typeof spawn> | undefined;
let socket: WebSocket | undefined;

async function until<T>(label: string, probe: () => Promise<T>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await probe();
    if (value) return value;
    await pause(150);
  }
  throw Error('Timed out waiting for ' + label);
}

try {
  const api = await t.app.listen({ port: 0, host: '127.0.0.1' });
  const owner = await t.addUser('store-owner@example.test');
  const headers = { authorization: 'Bearer ' + owner };
  const created = await t.app.inject({ method: 'POST', url: '/v1/stores', headers, payload: { name: 'Mobile Shop' } });
  const base = '/v1/stores/' + created.json().id;
  const zone = await t.app.inject({ method: 'POST', headers, url: base + '/shipping/zones',
    payload: { name: 'Domestic', countryCodes: ['US'], regions: [], active: true } });
  assert.equal(zone.statusCode, 201, zone.body);
  const rate = await t.app.inject({ method: 'POST', headers, url: base + '/shipping/zones/' + zone.json().id + '/rates',
    payload: { name: 'Standard', rateType: 'flat', priceCents: 500, minOrderCents: null, maxOrderCents: null,
      minWeightGrams: null, maxWeightGrams: null, deliveryEstimate: '3 days', active: true } });
  assert.equal(rate.statusCode, 201, rate.body);
  const enableManual = () => t.app.inject({ method: 'PUT', headers, url: base + '/settings/payments',
    payload: { values: { manualPaymentMethods: [{ id: crypto.randomUUID(), kind: 'custom', bankCode: 'custom',
      name: 'Pay on delivery', instructions: 'Pay upon delivery.', enabled: true, accountName: '', accountNumber: '',
      branch: '', accountType: '', routingCode: '' }] } } });
  const trial = await enableManual();
  assert.equal(trial.statusCode, 402, trial.body);
  await t.client.query("update platform_subscriptions set status='active', plan_id=(select id from platform_subscription_plans where slug <> 'free-trial' limit 1) where store_id=$1", [created.json().id]);
  const active = await enableManual();
  assert.equal(active.statusCode, 200, active.body);
  const product = await t.app.inject({ method: 'POST', url: base + '/products', headers,
    payload: { title: 'Canvas tote', priceCents: 2900, status: 'active', quantity: 5 } });
  assert.equal(product.statusCode, 201, product.body);
  assert.equal((await t.app.inject({ method: 'PUT', url: base + '/storefront/design', headers,
    payload: { theme: 'fashion-snapshop', layout: 'modern-boutique' } })).statusCode, 200);
  const configUrl = base + '/theme-editor/config';
  const { config, version } = (await t.app.inject({ method: 'GET', headers, url: configUrl })).json();
  config.templates.home = { sections: [{ id: 'products', type: 'featured-products', settings: { heading: 'In store' } }] };
  for (const key of ['product:before', 'cart:after']) {
    config.templates[key] = { sections: [{ id: 'story', type: 'rich-text', settings: { heading: 'Local studio' } }] };
  }
  const saved = await t.app.inject({ method: 'PUT', url: configUrl, headers, payload: { config, expectedVersion: version } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await t.app.inject({ method: 'POST', url: base + '/storefront/publish', headers,
    payload: { expectedVersion: saved.json().version } })).statusCode, 200);

  next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '31847'],
    { cwd: frontend, windowsHide: true, stdio: 'inherit', env: { ...process.env, NEXT_PUBLIC_API_URL: api, NODE_ENV: 'production' } });
  const shop = origin + '/shop/mobile-shop';
  await until('Next.js storefront', async () => {
    if (next?.exitCode != null) throw Error('Next.js could not start. Check port 31847.');
    const response = await fetch(shop).catch(() => null);
    if (!response) return false;
    assert.equal(response.status, 200);
    return (await response.text()).includes('Canvas tote');
  });
  browser = spawn(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const port = await until('Chrome', () => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''));
  const targets = await (await fetch('http://127.0.0.1:' + port.split('\n')[0]!.trim() + '/json/list')).json();
  const ws = new WebSocket(targets.find((item: { type: string }) => item.type === 'page').webSocketDebuggerUrl);
  socket = ws;
  await new Promise<void>(resolve => { ws.onopen = () => resolve(); });
  let id = 0;
  function command(method: string, params: object) {
    const requestId = ++id;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Timeout ' + method)), 15000);
      ws.onmessage = event => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== requestId) return;
        clearTimeout(timer);
        if (reply.error) reject(Error(reply.error.message));
        else resolve(reply.result);
      };
      ws.send(JSON.stringify({ id: requestId, method, params }));
    });
  }
  async function evaluate(expression: string) {
    const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw Error(JSON.stringify(reply.exceptionDetails));
    return (reply.result as { value: unknown }).value;
  }
  async function visit(path: string, selector: string) {
    await command('Page.navigate', { url: shop + path });
    await until(path || 'home', () => evaluate(`location.href === ${JSON.stringify(shop + path)} && document.readyState === 'complete' && Boolean(document.querySelector(${JSON.stringify(selector)}))`));
    await pause(350);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Horizontal overflow on ' + path);
    console.log('Fits at 320px', path || 'home');
  }
  await command('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
  await visit('', '.ssc-product-grid');
  await visit('/products/canvas-tote', '.ssc-pdp-add');
  assert.equal(await evaluate('document.body.innerText.includes("Local studio")'), true);
  await evaluate('document.querySelector(\'[aria-label="Increase quantity"]\').click()');
  await pause(150);
  await evaluate('document.querySelector(".ssc-pdp-add").click()');
  await until('guest cart persisted in the API', () => evaluate(`fetch('/api/storefront/mobile-shop/cart').then(r => r.json()).then(data => Object.values(data.quantities).includes(2))`));
  await evaluate('localStorage.clear()');
  await visit('/cart', '.snap-cart-items');
  assert.equal(await evaluate('document.body.innerText.includes("Local studio")'), true);
  async function waitForPage(label: string, condition: string) {
    try { await until(label, () => evaluate(condition)); }
    catch (error) { console.log(await evaluate('document.body.innerText')); throw error; }
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, label);
    console.log('Fits at 320px', label);
  }
  await visit('/shipping', 'input[name=email]');
  await evaluate(`(() => {
    const form = document.querySelector('input[name=email]').form;
    for (const [name, value] of Object.entries({firstName:'Test',lastName:'Buyer',email:'buyer@example.test',
      phone:'2025550101',address1:'12 Test Street',city:'Seattle',region:'WA',postalCode:'98101',countryCode:'US'})) {
      if (form.elements[name]) form.elements[name].value = value;
    }
    form.requestSubmit();
  })()`);
  await waitForPage('shipping rates', 'Boolean(document.querySelector("input[name=shippingRate]:checked"))');
  await evaluate('[...document.querySelectorAll("button")].find(b=>b.innerText.includes("Continue to payment")).click()');
  await waitForPage('checkout', 'Boolean(document.querySelector("input[name=manual-payment-method]"))');
  await evaluate('document.querySelector("input[name=manual-payment-method]").click()');
  const place = '[...document.querySelectorAll("button")].find(b=>b.innerText.includes("Place order") && !b.disabled)';
  await waitForPage('payment option', 'Boolean(' + place + ')');
  await evaluate(`(() => {
    const send = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (String(url).endsWith('/manual-orders')) window.submitted = JSON.parse(options.body);
      return send(url, options);
    };
  })()`);
  await evaluate(place + '.click()');
  await waitForPage('confirmation', 'document.body.innerText.includes("Awaiting payment")');
  const submitted = await evaluate('window.submitted') as Record<string, unknown>;
  assert.ok(submitted.checkoutAttemptId);
  const retry = (changes: Record<string, unknown>) => t.app.inject({ method: 'POST', url: '/public/stores/mobile-shop/manual-orders',
    payload: { ...submitted, ...changes } });
  const replay = await retry({});
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal((await retry({ address: { ...(submitted.address as object), city: 'Tacoma' } })).statusCode, 409);
  assert.equal((await retry({ checkoutAttemptId: crypto.randomUUID(), shippingRateId: null })).json().error, 'shipping_rate_required');
  const orders = await t.app.inject({ method: 'GET', headers, url: base + '/orders' });
  assert.equal(orders.json().total, 1, orders.body);
  assert.equal(orders.json().items[0].id, replay.json().orderId);
  assert.equal(orders.json().items[0].payment_status, 'pending');
  assert.equal(orders.json().items[0].total_cents, 6300);
  await until('empty server cart', () => evaluate(`fetch('/api/storefront/mobile-shop/cart').then(r => r.json()).then(data => !Object.keys(data.quantities).length)`));
  console.log('Guest checkout passed with one local unpaid order.');
} finally {
  socket?.close();
  browser?.kill();
  next?.kill();
  await t.app.close();
  await t.db.destroy();
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
