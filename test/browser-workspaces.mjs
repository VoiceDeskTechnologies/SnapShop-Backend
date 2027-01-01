// Run with tsx after building the adjacent frontend. No cloud credentials required.
import headings from './workspace-headings.json' with {type:'json'};
import { chromium } from 'playwright-core';
import { checkMerchantSettings, checkResultsScrolling, checkLanding, checkRegistration, checkMenus, checkStorefrontRoutes } from './workspace-interactions.mjs';
import { createTestDb } from './helpers.ts';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';

const frontend = resolve(process.env.FRONTEND_DIR || fileURLToPath(new URL('../../frontend/', import.meta.url)));
const output = resolve(process.env.REPORT_DIR || join(tmpdir(), 'snapshop-workspaces'));
await mkdir(output, { recursive:true });
const t = await createTestDb(undefined, undefined, undefined, 20000);
const auth = createServer();
let next, browser;
try {
  const email = 'owner@example.test';
  const owner = await t.addUser(email);
  const user = { id: owner, email, aud:'authenticated', role:'authenticated', user_metadata:{full_name:'Casey Lane'}, app_metadata:{} };
  auth.on('request', (req,res) => {
    const ok = req.url === '/auth/v1/user' && req.headers.authorization === 'Bearer ' + owner;
    res.writeHead(ok ? 200 : 401, {'Content-Type':'application/json'});
    res.end(JSON.stringify(ok ? user : {message:'Unknown test session'}));
  });
  await new Promise(resolve => auth.listen(0, '127.0.0.1', resolve));
  const api = await t.app.listen({host:'127.0.0.1',port:0});
  async function request(url, payload, method = payload ? 'POST' : 'GET') {
    const r = await t.app.inject({method, url:'/v1'+url, payload, headers:{authorization:'Bearer '+owner}});
    assert.ok(r.statusCode < 300, url+' '+r.body);
    return r.json();
  }
  const sql = async (query,...args) => (await t.client.query(query,args)).rows[0];
  const {id:storeId} = await request('/stores',{name:'Kingston Design Collective'});
  const base = '/stores/'+storeId;
  await sql("insert into platform_admins(user_id,email,role) values ($1,$2,'SUPER_ADMIN')",owner,email);
  const {id:plan} = await sql("select id from platform_subscription_plans where monthly_price_cents>0 order by monthly_price_cents desc limit 1");
  await sql("update platform_subscriptions set status='active', plan_id=$1 where store_id=$2",plan,storeId);
  await request(base+'/settings/payments',{values:{payment_snap_enabled:true}},'PUT');
  const {id:productId} = await request(base+'/products',{title:'Canvas tote',priceCents:2900,status:'active',quantity:15});
  const {id:collectionId} = await sql("insert into collections(store_id,title,handle) values ($1,'Field notes','field-notes') returning id",storeId);
  const {id:orderId} = await sql("insert into orders(store_id,order_number,email,currency,total_cents,payment_status) values ($1,1005,'buyer@example.test','USD',2900,'paid') returning id",storeId);
  const {id:domainId} = await sql("insert into store_domains(store_id,hostname) values ($1,'shop.example.test') returning id",storeId);
  const {id:themeId,slug} = await sql("select id, slug from themes where slug='fashion-snapshop'");
  const {ticket} = await request(base+'/support/tickets',{subject:'Delivery options',message:'Which delivery options are available?'});
  const {topic} = await request(base+'/forum/topics',{title:'New arrivals',category:'products',body:'How do you organize a new collection?'});
  const appSlug = 'snap-reviews';
  const {app} = await request(base+'/apps/'+appSlug);
  await request(base+'/apps/'+appSlug+'/install',{permissions:app.permissions,permissionApproval:true});
  const values = {merchantId:owner,storeId,domainId,orderId,themeId,slug,productId,collectionId,ticketId:ticket.id,topicId:topic.id,appSlug,module:'unknown-module'};
  const port=process.env.TEST_PORT || '31876';
  const origin = 'http://127.0.0.1:'+port;
  next = spawn(process.execPath,['node_modules/next/dist/bin/next','start','-p',port,'-H','127.0.0.1'],{
    cwd:frontend,windowsHide:true,stdio:'inherit',env:{ ...process.env,NEXT_TELEMETRY_DISABLED:'1',NEXT_PUBLIC_API_URL:api, NEXT_PUBLIC_WEB_URL:origin,
      NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:'+auth.address().port,NEXT_PUBLIC_SUPABASE_ANON_KEY:'local-test' }
  });
  for(let n=0;n<100;n++){
    assert.equal(next.exitCode,null);
    if(await fetch(origin+'/icon.png').catch(()=>false)) break;
    await pause(150);
  }
  browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,args:['--no-proxy-server']});
  const context = await browser.newContext({viewport:{width:320,height:760},hasTouch:true});
  const session = {access_token:owner,refresh_token:'test',expires_in:3600,expires_at:Math.ceil(Date.now()/1000)+3600,token_type:'bearer',user};
  await context.addCookies([{url:origin,name:'sb-127-auth-token',value:'base64-'+Buffer.from(JSON.stringify(session)).toString('base64url')}]);
  await context.route('**/*',route=>{
    const req=route.request();
    if(new URL(req.url()).origin!==origin || req.headers()['next-router-prefetch']) return route.abort();
    return route.continue();
  });
  if (process.env.BRAND_WORKSPACE) {
    const landing = await browser.newPage();
    try {
      const favicon = await landing.request.get(origin + '/icon.png');
      assert.equal(favicon.status(), 200);
      assert.match(favicon.headers()['content-type'], /^image\/png/);
      assert.equal((await favicon.body()).readUInt8(25), 6, 'PNG icon must have an alpha channel');
      await landing.goto(origin + '/');
      assert.match(await landing.title(), /KwikPages/);
      const logo = landing.locator('header').getByRole('img', { name: 'KwikPages', exact: true }).first();
      await logo.waitFor();
      assert.ok(await logo.evaluate(async image => {
        await image.decode();
        return image.naturalWidth > 0;
      }));
      assert.ok(await landing.locator('link[rel="icon"][href^="/icon.png"]').count());
    } finally {
      await landing.close();
    }

    const payments = await context.newPage();
    try {
      await payments.goto(origin + '/settings/payments');
      await payments.getByRole('heading', { name: 'KwikPay', exact: true }).waitFor();
    } finally {
      await payments.close();
    }
    assert.equal((await sql('select developer from themes where id=$1', themeId)).developer, 'KwikPages');
    assert.equal((await sql('select developer from platform_apps where slug=$1', appSlug)).developer, 'KwikPages');
    console.log('KwikPages wordmark, transparent favicon, KwikPay settings and migrated catalog branding passed.');
  }
  const redirects = {'/admin/support/[ticketId]':'/admin/support?ticket='+ticket.id,'/settings/staff':'/settings/users','/settings/navigation':'/online-store/navigation','/settings/payments/paypal/callback':'/settings/payments?paypalError=permission_not_granted'};
  const routes=[];
  for(const root of ['(app)','admin']){
    const files=await readdir(join(frontend,'src/app',root),{recursive:true});
    for(const file of files.filter(f=>f.endsWith('page.tsx')).sort()){
      const pattern=(root==='admin'?'/admin/':'/')+file.replaceAll('\\','/').replace(/\/?page\.tsx$/,'');
      for(const section of pattern.includes('[section]')?['billing','markets','brand','metafields','languages','gift-cards','shipping-configuration','payments-configuration']:['']){
        const key=pattern.replace(/\/$/,'').replace('[section]',section);
        const url=key.replace(/\[(\w+)\]/g,(_,k)=>values[k])+(key==='/platform-checkout'?'?purpose=plan&interval=monthly&id='+plan:'');
        routes.push({key,url,expected:redirects[key] || url.replace(/^\/dashboard\/apps/,'/apps')});
      }
    }
  }
  assert.deepEqual(routes.map(r=>r.key).sort(),Object.keys(headings).sort());
  if (process.env.SUPPORT_CHAT_WORKSPACE) {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const staffReply = '/platform/support/tickets/' + ticket.id + '/messages';
    try {
      await page.goto(origin + '/help-support');
      await request(staffReply, { body: 'A live reply from support', visibility: 'public' });
      await page.getByRole('link', { name: /Help & Support/ }).getByLabel('1 unread support message').waitFor();
      await page.goto(origin + '/help-support/' + ticket.id);
      const log = page.getByRole('log', { name: 'Support conversation' });
      await log.getByText('A live reply from support', { exact: true }).waitFor();
      await page.getByRole('link', { name: /Your requests/ }).getByLabel('1 unread support message').waitFor({ state: 'hidden' });
      await page.getByLabel('Attach files').setInputFiles({ name: 'details.txt', mimeType: 'text/plain', buffer: Buffer.from('Test details') });
      await page.getByText('details.txt', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Remove details.txt' }).click();
      await page.getByRole('textbox', { name: 'Write a message' }).fill('Sent from the merchant chat');
      await page.getByRole('button', { name: 'Send reply' }).click();
      await log.getByText('Sent from the merchant chat', { exact: true }).waitFor();
      await request(staffReply, { body: 'Updated without a page reload', visibility: 'public' });
      await log.getByText('Updated without a page reload', { exact: true }).waitFor();

      await page.goto(origin + '/admin/support?ticket=' + ticket.id);
      await log.getByText('Sent from the merchant chat', { exact: true }).waitFor();
      const details = page.locator('summary').filter({ hasText: 'Ticket details' }).locator('..');
      await details.locator('summary').click();
      assert.equal(await details.evaluate(el => el.open), false);
      await details.locator('summary').click();
      assert.equal(await details.evaluate(el => el.open), true);
      await request(base + '/support/tickets/' + ticket.id + '/messages', { body: 'A live merchant reply' });
      await log.getByText('A live merchant reply', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Internal note', exact: true }).click();
      await page.getByRole('textbox', { name: 'Write an internal note' }).fill('Private staff note');
      await page.getByRole('button', { name: 'Send internal note' }).click();
      await log.getByText('Private staff note', { exact: true }).waitFor();

      await page.goto(origin + '/snapbot/workspace');
      await page.getByRole('heading', { name: 'What are you building?' }).waitFor();
      await page.getByRole('button', { name: 'Build a luxury skincare store' }).click();
      assert.equal(await page.getByRole('textbox', { name: 'Message SnapBot' }).inputValue(), 'Build a luxury skincare store');
      console.log('Live support messages, read badges, attachments, admin sections and SnapBot composer passed.');
    } finally {
      await page.close();
    }
  }
  if (process.env.PLAN_PAYMENT_WORKSPACE) {
    const page = await context.newPage();
    const paypalId = process.env.PAYPAL_CLIENT_ID;
    const paypalSecret = process.env.PAYPAL_CLIENT_SECRET;
    page.setDefaultTimeout(15000);
    try {
      await page.goto(origin + '/admin/settings?tab=subscriptions');
      const paypal = page.getByRole('form', { name: 'PayPal plan payments' });
      const stripe = page.getByRole('form', { name: 'Stripe plan payments' });
      await paypal.getByRole('button', { name: 'On', pressed: true }).waitFor();
      await stripe.getByRole('button', { name: 'Off', pressed: true }).waitFor();
      await stripe.getByRole('button', { name: 'On' }).click();
      await stripe.getByRole('button', { name: 'On', pressed: true }).waitFor();
      await stripe.getByRole('button', { name: 'Off' }).click();
      await stripe.getByRole('button', { name: 'Off', pressed: true }).waitFor();
      await paypal.getByRole('button', { name: 'Off' }).click();
      await paypal.getByRole('button', { name: 'Off', pressed: true }).waitFor();
      await page.goto(origin + '/platform-checkout?purpose=plan&interval=monthly&id=' + plan);
      await page.getByText('Plan checkout is currently unavailable.').waitFor();

      await page.goto(origin + '/admin/settings?tab=subscriptions');
      await paypal.getByRole('button', { name: 'On' }).click();
      await paypal.getByRole('button', { name: 'On', pressed: true }).waitFor();
      await page.goto(origin + '/platform-checkout?preview=1');
      await page.getByRole('heading', { name: 'Checkout preview' }).waitFor();
      await page.getByLabel('First name', { exact: true }).waitFor();
      await page.locator('select[name="country"]').waitFor();
      await page.getByRole('button', { name: 'Pay with debit or credit card' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Continue to Stripe' }).count(), 0);
      process.env.PAYPAL_CLIENT_ID = 'paypal-browser-fixture';
      process.env.PAYPAL_CLIENT_SECRET = 'test-only';
      await page.addInitScript(() => {
        window.paypal = { createInstance: async () => ({
          findEligibleMethods: async () => ({ isEligible: () => true }),
          createPayPalOneTimePaymentSession: async () => ({ start: async () => {} }),
          createCardFieldsOneTimePaymentSession: () => ({
            createCardFieldsComponent: ({ placeholder }) => Object.assign(document.createElement('input'), { placeholder }),
            submit: async (orderId, options) => {
              window.paypalBillingFixture = options.billingAddress;
              return { state: 'succeeded', data: { orderId } };
            },
          }),
        }) };
      });
      let orderBilling;
      await page.route('**/api/paypal/platform/config', route => route.fulfill({ json: { clientToken: 'fixture', sdkUrl: '/fixture.js' } }));
      await page.route('**/api/paypal/platform/orders', route => {
        orderBilling = route.request().postDataJSON().billing;
        return route.fulfill({ json: { id: 'test-plan-order' } });
      });
      await page.route('**/api/paypal/platform/orders/test-plan-order/capture', route => route.fulfill({ json: { ok: true } }));
      await page.goto(origin + '/platform-checkout?purpose=plan&interval=monthly&id=' + plan);
      await page.locator('paypal-button').waitFor();
      await page.getByLabel('First name', { exact: true }).fill('Casey');
      await page.getByLabel('Last name', { exact: true }).fill('Lane');
      await page.getByLabel('Street address', { exact: true }).fill('123 Test Street');
      await page.getByLabel('City or town', { exact: true }).fill('Kingston');
      await page.locator('select[name="country"]').selectOption('JM');
      await page.getByRole('button', { name: 'Pay with debit or credit card' }).click();
      await page.getByPlaceholder('Card number', { exact: true }).waitFor();
      await page.getByRole('button', { name: /^Pay [^w]/ }).click();
      await page.waitForURL(origin + '/billing-plan?purchase=complete');
      assert.equal(orderBilling.country, 'JM');
      assert.deepEqual(await page.evaluate(() => window.paypalBillingFixture), { streetAddress: '123 Test Street', city: 'Kingston', state: '', postalCode: '', countryCode: 'JM' });
      console.log('Plan provider On/Off controls, billing details and hosted-card handoff passed.');
    } finally {
      if (paypalId === undefined) delete process.env.PAYPAL_CLIENT_ID;
      else process.env.PAYPAL_CLIENT_ID = paypalId;
      if (paypalSecret === undefined) delete process.env.PAYPAL_CLIENT_SECRET;
      else process.env.PAYPAL_CLIENT_SECRET = paypalSecret;
      await page.close();
    }
  }
  if (process.env.PAYMENT_PROVIDERS_WORKSPACE) {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    try {
      await page.goto(origin + '/settings/payments');
      const search = page.getByRole('searchbox', { name: 'Search providers' });
      await search.fill('PayPal');
      await page.getByRole('heading', { name: 'PayPal', exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Stripe', exact: true }).count(), 0);
      await search.fill('no match');
      await page.getByText('No providers match your search.').waitFor();
      await page.getByRole('button', { name: 'Clear provider search' }).click();
      const kwikpay = page.getByRole('link', { name: 'Manage', exact: true });
      await kwikpay.waitFor();
      assert.ok((await search.boundingBox()).width <= 225);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await kwikpay.click();
      await page.waitForURL(origin + '/settings/payments/kwikpay');
      await page.getByRole('heading', { name: 'Proposed launch fees' }).waitFor();
      await page.getByText('0.35%', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'View payouts' }).waitFor();
      await page.getByRole('button', { name: 'Disable workspace', exact: true }).click();
      await page.getByText('KwikPay workspace disabled.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Enable workspace', exact: true }).click();
      await page.getByText('KwikPay workspace enabled.', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Payments', exact: true }).last().click();
      await search.waitFor();
      await page.setViewportSize({ width: 1440, height: 900 });
      const stripe = page.getByRole('heading', { name: 'Stripe', exact: true });
      const connect = page.getByRole('button', { name: 'Connect Stripe', exact: true });
      assert.ok((await connect.boundingBox()).x > (await stripe.boundingBox()).x);
      console.log('Payment provider search, right-aligned actions, and KwikPay workspace settings passed.');
    } finally {
      await page.close();
    }
  }
  if (process.env.ORDER_ACTIONS_WORKSPACE) {
    const { items: [variant] } = await request(base + '/order-products');
    const { order } = await request(base + '/orders', { items: [{ variantId: variant.variant_id, quantity: 1 }] });
    const mobile = await context.newPage();
    mobile.setDefaultTimeout(15000);
    try {
      await mobile.goto(origin + '/orders');
      const selection = mobile.getByRole('checkbox', { name: 'Select order #' + order.order_number, exact: true });
      const all = mobile.getByRole('checkbox', { name: 'Select all orders on this page', exact: true });
      await selection.check();
      await mobile.getByText('1 selected', { exact: true }).waitFor();
      assert.equal(await all.evaluate(input => input.indeterminate), true);
      await mobile.getByRole('button', { name: 'Clear selection' }).click();
      assert.equal(await selection.isChecked(), false);
      await all.check();
      await mobile.getByText('2 selected', { exact: true }).waitFor();

      const deleteSelected = mobile.getByRole('button', { name: 'Delete selected', exact: true });
      mobile.once('dialog', prompt => prompt.dismiss());
      await deleteSelected.click();
      await selection.waitFor();

      await mobile.setViewportSize({ width: 1440, height: 900 });
      const paidAction = mobile.getByRole('button', { name: 'Actions for order #1005', exact: true });
      await paidAction.click();
      const paidDialog = mobile.getByRole('dialog', { name: 'Order #1005 actions' });
      const deletePaid = paidDialog.getByRole('button', { name: 'Delete order', exact: true });
      mobile.once('dialog', prompt => prompt.accept());
      await deletePaid.click();
      await paidAction.waitFor({ state: 'hidden' });
      await paidDialog.waitFor({ state: 'hidden' });
      await mobile.getByText('1 selected', { exact: true }).waitFor();

      const { order: second } = await request(base + '/orders', { items: [{ variantId: variant.variant_id, quantity: 1 }] });
      await mobile.reload();
      await all.check();
      await mobile.getByText('2 selected', { exact: true }).waitFor();
      mobile.once('dialog', prompt => prompt.accept());
      await deleteSelected.click();
      await mobile.getByRole('heading', { name: 'No orders yet' }).waitFor();
      const listed = await request(base + '/orders');
      assert.equal(listed.total, 0);
      const retained = await request(base + '/orders/' + orderId);
      assert.equal(retained.order.payment_status, 'paid');
      assert.ok(retained.order.deleted_at);
      assert.ok((await request(base + '/orders/' + second.id)).order.deleted_at);
      await t.client.exec('alter table public.orders rename column deleted_at to deleted_at_test');
      try {
        await mobile.reload();
        await mobile.getByText(/Order deletion will be available after the database update/).waitFor();
        await paidAction.click();
        await paidDialog.getByRole('link', { name: 'View order' }).waitFor();
        assert.equal(await deletePaid.count(), 0);
        await mobile.keyboard.press('Escape');
        assert.equal(await all.count(), 0);
      } finally {
        await t.client.exec('alter table public.orders rename column deleted_at_test to deleted_at');
      }
      console.log('Order selection, paid-order deletion, and list recovery before the database migration passed.');
    } finally {
      await mobile.close();
    }
  }
  if (process.env.APP_INSTALL_WORKSPACE) {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const wishlistDetail = origin + '/apps/wishlist';
    const configurationUrl = base + '/theme-editor/config';
    try {
      await page.goto(wishlistDetail);
      await page.getByRole('checkbox', { name: 'I approve the listed permissions for this store.' }).check();
      await page.getByRole('button', { name: 'Install App', exact: true }).click();
      await page.waitForURL(url => url.pathname === '/online-store/editor' && url.searchParams.get('app') === 'wishlist');
      await page.getByText(/Wishlist was installed/).waitFor();
      const wishlist = page.getByRole('article', { name: 'Wishlist', exact: true });
      const reviews = page.getByRole('article', { name: 'Snap Reviews', exact: true });
      const launcher = wishlist.getByRole('checkbox', { name: 'Wishlist launcher' });
      assert.equal(await launcher.isChecked(), false);
      await reviews.getByRole('button', { name: 'Edit product template' }).waitFor();

      const { publishedVersion } = await request(configurationUrl);
      await launcher.check();
      for (let attempt = 0; attempt < 40; attempt++) {
        const { config } = await request(configurationUrl);
        if (config.appEmbeds.some(embed => embed.appId === 'wishlist' && embed.enabled)) break;
        await pause(250);
      }
      const draft = await request(configurationUrl);
      assert.ok(draft.config.appEmbeds.some(embed => embed.appId === 'wishlist' && embed.enabled));
      assert.equal(draft.publishedVersion, publishedVersion);

      await page.goto(wishlistDetail);
      await page.getByRole('link', { name: 'View in website editor' }).click();
      await wishlist.waitFor();
      assert.equal(await launcher.isChecked(), true);
      await reviews.getByRole('button', { name: 'Edit product template' }).click();
      await page.getByRole('button', { name: 'Canvas tote', exact: true }).first().waitFor();

      await page.goto(wishlistDetail);
      const uninstall = page.getByRole('button', { name: 'Uninstall app', exact: true });
      page.once('dialog', dialog => dialog.dismiss());
      await uninstall.click();
      await uninstall.waitFor();
      page.once('dialog', dialog => dialog.accept());
      await uninstall.click();
      await page.getByRole('button', { name: 'Install App', exact: true }).waitFor();
      await page.goto(origin + '/online-store/editor?panel=apps');
      await reviews.waitFor();
      assert.equal(await wishlist.count(), 0);
      console.log('App install opens the editor, Wishlist changes stay in draft, and App Store uninstall removes the app.');
    } finally {
      await page.close();
    }
  }
  if (process.env.EDITOR_MOBILE_LAYOUT) {
    const configurationUrl = base + '/theme-editor/config';
    const { config, version } = await request(configurationUrl);
    config.sectionGroups.footer = { sections: [{
      id: 'mobile-payment-footer', type: 'footer', enabled: true,
      settings: { paymentAlignment: 'center', paymentBrands: 'visa,mastercard,amex,paypal,apple-pay,google-pay' },
      blocks: [],
    }] };
    const saved = await request(configurationUrl, { config, expectedVersion: version }, 'PUT');
    await request(base + '/storefront/publish', { expectedVersion: saved.version });
    const { slug } = await sql('select slug from stores where id=$1', storeId);
    const mobile = await context.newPage();
    mobile.setDefaultTimeout(15000);
    try {
      await mobile.goto(origin + '/online-store/editor');
      const tools = mobile.locator('.ssc-editor-tools-row');
      const controls = tools.locator(':is(.ssc-viewport-buttons, .ssc-history-buttons, .ssc-preview-tools) > button, .ssc-preview-tools summary, .ssc-editor-open-store');
      await tools.getByRole('button', { name: 'Mobile preview', exact: true }).waitFor();
      for (const width of [320, 375, 430]) {
        await mobile.setViewportSize({ width, height: 844 });
        assert.equal(await controls.count(), 9);
        const positions = await controls.evaluateAll(nodes => nodes.map(node => {
          const { top, bottom, left, right, height } = node.getBoundingClientRect();
          return { top, bottom, left, right, height };
        }));
        assert.ok(positions.every((position, index) => position.top === positions[0].top &&
          position.height >= 44 && position.left >= 0 && position.right <= width &&
          (index === 0 || position.left >= positions[index - 1].right)), 'Editor icons overflow or wrap at ' + width + 'px');
      }
      const mobilePreview = tools.getByRole('button', { name: 'Mobile preview', exact: true });
      await mobilePreview.click();
      await tools.getByRole('button', { name: 'Mobile preview', exact: true, pressed: true }).waitFor();
      await tools.locator('summary[aria-label="Editor actions"]').click();
      await tools.getByRole('button', { name: 'Keyboard shortcuts', exact: true }).waitFor();

      await mobile.goto(origin + '/shop/' + slug);
      const paymentList = mobile.locator('footer').getByRole('list', { name: 'Accepted payment methods', exact: true });
      await paymentList.waitFor();
      for (const width of [320, 375, 430]) {
        await mobile.setViewportSize({ width, height: 844 });
        const badges = await paymentList.getByRole('listitem').evaluateAll(items => items.map(item => {
          const { top, left, right, width, height } = item.getBoundingClientRect();
          return { top, left, right, width, height };
        }));
        assert.equal(badges.length, 6);
        assert.ok(badges.every((badge, index) => badge.top === badges[0].top &&
          badge.width === badges[0].width && badge.height === badges[0].height &&
          badge.left >= 0 && badge.right <= width && (index === 0 || badge.left > badges[index - 1].right)),
        'Footer badges overflow or wrap at ' + width + 'px');
      }
      console.log('Mobile editor toolbar and storefront footer badges fit at 320, 375, and 430px.');
    } finally {
      await mobile.close();
    }
  }

  if (process.env.PRODUCT_SWATCH_WORKSPACE) {
    const { id } = await request(base + '/products', { title: 'Swatch linen', priceCents: 4500, status: 'active', quantity: 5 });
    await request(base + '/products/' + id + '/variants', { variants: [
      { title: 'Small', priceCents: 4500, quantity: 5, options: { Size: 'S', Color: 'Sage Green' } },
      { title: 'Medium', priceCents: 4900, quantity: 3, options: { Size: 'M', Color: 'Lagoon (#178a8d)' } },
      { title: 'Large', priceCents: 5300, quantity: 0, options: { Size: 'L', Color: 'Dark Slate Blue' } },
      { title: 'Extra Large', priceCents: 5500, quantity: 2, options: { Size: 'XL', Color: 'Studio Mix' } },
    ] }, 'PUT');
    await request(base + '/collections/' + collectionId, { status: 'active', productIds: [id] }, 'PATCH');
    const configurationUrl = base + '/theme-editor/config';
    const { config, version } = await request(configurationUrl);
    config.templates.home = { sections: [{
      id: 'swatch-products', type: 'featured-products', enabled: true, settings: { heading: 'Shop linen', productHandles: 'swatch-linen', count: 4 }, blocks: [],
    }] };
    config.settings.pagePresentation = { product: { productStyles: { options: { mode: 'select', swatches: 'color' } } } };
    const saved = await request(configurationUrl, { config, expectedVersion: version }, 'PUT');
    await request(base + '/storefront/publish', { expectedVersion: saved.version });
    const { slug } = await sql('select slug from stores where id=$1', storeId);
    const storeUrl = origin + '/shop/' + slug;
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const swatchColor = button => getComputedStyle(button.querySelector('.ssc-swatch-circle')).backgroundColor;
    try {
      for (const path of ['', '/products', '/collections/field-notes']) {
        await page.goto(storeUrl + path);
        const colors = page.getByRole('group', { name: 'Swatch linen colors', exact: true });
        const sage = colors.getByRole('button', { name: 'Sage Green', exact: true });
        await sage.waitFor();
        assert.equal(await sage.evaluate(swatchColor), 'rgb(156, 175, 136)');
        assert.equal(await colors.getByRole('button').count(), 2);
        await colors.getByRole('button', { name: 'Lagoon', exact: true }).click();
        const quickView = page.getByRole('dialog', { name: 'Quick view Swatch linen', exact: true });
        await quickView.getByRole('button', { name: 'Lagoon', exact: true, pressed: true }).waitFor();
        await quickView.locator('strong', { hasText: /49\.00/ }).waitFor();
        await quickView.getByRole('button', { name: 'Sage Green', exact: true }).click();
        await quickView.locator('strong', { hasText: /45\.00/ }).waitFor();
        await quickView.getByRole('button', { name: 'Close quick view', exact: true }).click();
      }

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(storeUrl + '/products/swatch-linen');
      const picker = page.locator('.ssc-pdp-info');
      const lagoon = picker.getByRole('button', { name: 'Lagoon', exact: true });
      assert.equal(await lagoon.evaluate(swatchColor), 'rgb(23, 138, 141)');
      assert.equal(await lagoon.textContent(), '');
      assert.equal(await picker.getByRole('button', { name: 'Studio Mix', exact: true }).textContent(), 'Studio Mix');
      assert.equal(await picker.getByRole('button', { name: 'Dark Slate Blue', exact: true }).isDisabled(), true);
      await picker.getByRole('combobox', { name: 'Size', exact: true }).waitFor();
      console.log('Color swatches, Quick View selection, and published product picker passed.');
    } finally {
      await page.close();
    }
  }

  if (process.env.PRODUCT_TEMPLATE_WORKSPACE) {
    const related = await request(base + '/products', { title: 'Linen shirt', priceCents: 4500, status: 'active', quantity: 5 });
    assert.ok(related.id);
    await request(base + '/products/' + related.id + '/variants', { variants: [
      { title: 'Small', priceCents: 4500, quantity: 5, options: { Size: 'S' } },
      { title: 'Medium', priceCents: 4900, quantity: 3, options: { Size: 'M' } },
      { title: 'Large', priceCents: 5300, quantity: 0, options: { Size: 'L' } },
    ] }, 'PUT');
    const installation = await sql('select id from store_app_installations where store_id=$1 and app_id=$2', storeId, app.id);
    const reviewPath = base + '/apps/installations/' + installation.id + '/records';
    for (const [status, title, rating] of [['published', 'Excellent tote', 4], ['pending', 'Unpublished review', 1]]) {
      await request(reviewPath, { recordType: 'review', title, status, data: {
        productId, customerEmail: 'private-buyer@example.test', rating, review: title + ' body',
      } });
    }
    const configurationUrl = base + '/theme-editor/config';
    const { config, version } = await request(configurationUrl);
    config.settings.themeStudio = { ...config.settings.themeStudio, metafields: [
      { key: 'custom.fabric_care', name: 'Fabric care', resource: 'product', type: 'text', values: { 'canvas-tote': 'Spot clean the canvas.' } },
    ] };
    await request(configurationUrl, { config, expectedVersion: version }, 'PUT');
    const detail = await request(base + '/products/' + productId);
    assert.equal(detail.reviews.count, 1);
    assert.equal(detail.reviews.average, 4);
    const editor = await context.newPage();
    editor.setDefaultTimeout(15000);
    await editor.setViewportSize({ width: 1600, height: 900 });
    try {
      await editor.goto(origin + '/online-store/editor');
      await editor.getByRole('button', { name: 'Homepage', exact: true }).click();
      const picker = editor.getByRole('listbox', { name: 'Choose storefront page' });
      await picker.waitFor();
      assert.equal(await picker.getByRole('option', { name: /above|below/i }).count(), 0);
      await picker.getByRole('option', { name: /Canvas tote/ }).click();
      const preview = editor.frameLocator('iframe[title$="draft preview"]');
      await preview.getByRole('heading', { name: 'Canvas tote', exact: true }).waitFor();
      await preview.getByRole('heading', { name: 'Customer reviews', exact: true }).waitFor();
      await preview.getByText('Excellent tote body', { exact: true }).waitFor();
      assert.equal(await preview.getByText('Unpublished review body', { exact: true }).count(), 0);
      await preview.getByRole('heading', { name: 'You may also like', exact: true }).waitFor();
      assert.equal(await preview.getByText('No content for this product', { exact: true }).count(), 0);
      assert.equal(await preview.locator('[data-product-preview-block="vendor"]').count(), 0);
      const mainProduct = preview.locator('.ssc-product-main');
      const infoBelow = preview.locator('.ssc-product-below');
      assert.ok(await mainProduct.evaluate(element => {
        const image = element.querySelector('.ssc-pdp-main-image').getBoundingClientRect();
        const link = element.querySelector('.ssc-pdp-back').getBoundingClientRect();
        return link.bottom <= image.top && Math.abs(link.left - image.left) < 2;
      }));
      assert.ok(await infoBelow.evaluate(element => {
        const main = element.parentElement.querySelector(':scope > .ssc-product-main');
        const rect = main.getBoundingClientRect();
        const panels = [...element.querySelectorAll(':scope > section')].map(section => section.getBoundingClientRect());
        return panels.length === 2 && panels[0].top >= rect.bottom && panels[1].top >= panels[0].bottom &&
          panels.every(panel => Math.abs(panel.width - rect.width) < 2);
      }));

      const template = editor.getByRole('region', { name: 'Product template' });
      const heading = preview.getByRole('heading', { name: 'Canvas tote', exact: true });
      await heading.click();
      const productSettings = editor.getByRole('complementary', { name: 'Product settings' });
      await productSettings.getByRole('heading', { name: 'Product title' }).waitFor();
      await preview.locator('[data-product-preview-block="title"][data-product-selected]').waitFor();
      await productSettings.getByLabel('Text size').selectOption('48');
      await productSettings.getByLabel('Text color').fill('#502183');
      await productSettings.getByLabel('Background color').fill('#ffe2da');
      await productSettings.getByLabel('Block width').selectOption('75');
      await preview.locator('[data-product-preview-block="title"][data-product-background]').waitFor();
      const titleDesign = el => ({
        size: getComputedStyle(el).fontSize,
        color: getComputedStyle(el).color,
        background: getComputedStyle(el.parentElement).backgroundColor,
        width: el.parentElement.style.width,
      });
      const expectedTitleDesign = { size: '48px', color: 'rgb(80, 33, 131)', background: 'rgb(255, 226, 218)', width: '75%' };
      await editor.waitForFunction(() => document.querySelector('iframe').contentDocument
        .querySelector('[data-product-preview-block="title"]')?.style.width === '75%');
      assert.deepEqual(await heading.evaluate(titleDesign), expectedTitleDesign);

      await preview.locator('.ssc-pdp-main-image').click();
      await productSettings.getByRole('heading', { name: 'Product gallery' }).waitFor();
      await productSettings.getByLabel('Image shape').selectOption('landscape');
      await preview.locator('[data-product-preview-block="gallery"][data-product-ratio]').waitFor();
      assert.equal(await preview.locator('.ssc-pdp-main-image').evaluate(image => getComputedStyle(image).aspectRatio), '4 / 3');

      await template.getByRole('button', { name: 'Product layout', exact: true }).click();
      await productSettings.getByLabel('Media width on desktop').selectOption('65');
      const mediaLayout = preview.locator('.ssc-pdp[data-custom-media]');
      await mediaLayout.waitFor();
      assert.ok(await mediaLayout.evaluate(layout => {
        const gallery = layout.querySelector('.ssc-pdp-gallery');
        return Math.abs(gallery.getBoundingClientRect().width / layout.getBoundingClientRect().width - .65) < .03;
      }));
      await productSettings.getByLabel('Gallery arrangement').selectOption('grid');
      await preview.locator('[data-gallery-arrangement="grid"]').waitFor();
      await productSettings.getByLabel('Product gallery layout').selectOption('stacked');
      await preview.locator('[data-product-gallery="stacked"]').waitFor();
      await productSettings.getByRole('button', { name: 'Back to sections' }).click();

      const inspect = editor.getByRole('button', { name: 'Select elements in preview' });
      await inspect.click();
      await preview.locator('[data-product-preview-block]').first().waitFor({ state: 'detached' });
      await preview.getByRole('button', { name: 'Add to bag', exact: true }).click();
      await preview.getByText('1 item added to your bag.', { exact: true }).waitFor();
      await preview.getByRole('heading', { name: 'Your bag', exact: true }).waitFor();
      await preview.getByRole('button', { name: 'Close cart', exact: true }).last().click();
      await inspect.click();

      await editor.setViewportSize({ width: 390, height: 844 });
      await editor.getByRole('button', { name: 'Mobile preview', exact: true }).click();
      await heading.click();
      const mobileSettings = editor.getByRole('complementary', { name: 'Editor settings' });
      await mobileSettings.getByRole('heading', { name: 'Product title' }).waitFor();
      assert.equal(await mobileSettings.getByLabel('Text size').inputValue(), '48');
      await mobileSettings.getByRole('button', { name: 'Close panel', exact: true }).click();
      await editor.setViewportSize({ width: 1600, height: 900 });
      await editor.getByRole('button', { name: 'Desktop preview', exact: true }).click();
      await heading.click();
      await productSettings.getByRole('button', { name: 'Back to sections' }).click();

      const previewProduct = editor.getByLabel('Preview product');
      await previewProduct.selectOption({ label: 'Linen shirt' });
      const sample = preview.locator('[data-product-preview-block="title"]').getByRole('heading', { name: 'Linen shirt', exact: true });
      await sample.waitFor();
      assert.deepEqual(await sample.evaluate(titleDesign), expectedTitleDesign);

      await template.getByRole('button', { name: 'Variant picker', exact: true }).click();
      const pickerStyle = productSettings.getByLabel('Picker style');
      await pickerStyle.selectOption({ label: 'Square buttons' });
      const squareOption = preview.locator('[data-picker-style="square"]').getByRole('button', { name: 'S', exact: true });
      await squareOption.waitFor();
      assert.equal(await squareOption.evaluate(el => getComputedStyle(el).borderTopLeftRadius), '5px');

      await pickerStyle.selectOption({ label: 'Dropdown' });
      const dropdown = preview.getByRole('combobox', { name: 'Size', exact: true });
      await dropdown.waitFor();
      assert.equal(await dropdown.getByRole('option', { name: 'L (sold out)', exact: true }).isDisabled(), true);
      await inspect.click();
      await dropdown.selectOption('M');
      assert.match(await preview.locator('.ssc-pdp-price').textContent(), /49\.00/);

      await inspect.click();
      await pickerStyle.selectOption({ label: 'Pill buttons' });
      const pillOption = preview.locator('[data-picker-style="pills"]').getByRole('button', { name: 'M', exact: true });
      await pillOption.waitFor();
      assert.equal(await pillOption.evaluate(el => getComputedStyle(el).borderTopLeftRadius), '999px');
      assert.equal(await pillOption.getAttribute('aria-pressed'), 'true');
      await productSettings.getByRole('button', { name: 'Back to sections' }).click();

      await previewProduct.selectOption({ label: 'Canvas tote' });
      await preview.locator('[data-product-preview-block="title"]').getByRole('heading', { name: 'Canvas tote', exact: true }).waitFor();

      await template.getByLabel('Add product block', { exact: true }).selectOption('accordion');
      await productSettings.getByLabel('Row heading').fill('Fabric care');
      await productSettings.getByRole('textbox', { name: 'Fallback content', exact: true }).fill('Wash cold and air dry.');
      await productSettings.getByLabel('Dynamic content source').selectOption('metafield.product.custom.fabric_care');
      await preview.getByText('Fabric care', { exact: true }).waitFor();
      await productSettings.getByRole('button', { name: 'Back to sections' }).click();

      const stars = preview.locator('[data-product-preview-block="rating"]');
      await stars.hover();
      const handle = stars.locator('[draggable]');
      await handle.hover();
      const handleBox = await handle.boundingBox();
      const destination = await preview.locator('[data-product-preview-block="title"]').boundingBox();
      assert.ok(handleBox && destination);
      await editor.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await editor.mouse.down();
      await editor.mouse.move(destination.x + 30, destination.y + 4, { steps: 10 });
      await editor.mouse.move(destination.x + 34, destination.y + 5);
      await editor.mouse.up();
      await editor.waitForFunction(() => {
        const rating = document.querySelector('[data-product-block="rating"]');
        const title = document.querySelector('[data-product-block="title"]');
        return Boolean(rating && title && (rating.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING));
      });
      const previewRating = preview.locator('.ssc-pdp-info').getByRole('img', { name: '4 out of 5 stars' });
      await previewRating.waitFor();
      await stars.hover();
      await stars.getByRole('button', { name: 'Hide Star rating', exact: true }).click();
      await previewRating.waitFor({ state: 'detached' });
      await template.getByRole('button', { name: 'Show Star rating', exact: true }).click();
      await previewRating.waitFor();
      await template.getByRole('button', { name: 'Quantity selector', exact: true }).click();
      await productSettings.getByLabel('Place beside Add to cart when adjacent').check();
      await preview.locator('[data-inline-quantity] [data-product-inline="quantity"]').waitFor();
      await template.getByRole('button', { name: 'Buy buttons', exact: true }).click();
      await productSettings.getByLabel('Gift card product').selectOption({ label: 'Linen shirt' });
      await preview.getByRole('link', { name: 'Shop gift cards', exact: true }).waitFor();
      await editor.getByRole('button', { name: 'Publish', exact: true }).click();
      await editor.getByText('Storefront published.', { exact: true }).first().waitFor();
      await editor.reload();
      await editor.getByRole('button', { name: 'Homepage', exact: true }).click();
      await editor.getByRole('option', { name: /Canvas tote/ }).click();
      assert.equal(await editor.locator('[data-product-block="rating"]').evaluate(rating => rating.nextElementSibling?.getAttribute('data-product-block')), 'title');

      const store = await sql('select slug from stores where id=$1', storeId);
      const publicResponse = await t.app.inject({ method: 'GET', url: '/public/stores/' + store.slug + '/products/canvas-tote/reviews' });
      assert.equal(publicResponse.statusCode, 200, publicResponse.body);
      const publicReviews = publicResponse.json();
      assert.equal(publicReviews.reviews.count, 1);
      const publishedStore = await t.app.inject({ method: 'GET', url: '/public/stores/' + store.slug });
      const presentation = publishedStore.json().theme.pagePresentation.product;
      assert.equal(presentation.productStyles, undefined);
      const mainSection = presentation.productTemplate.sections.layout;
      assert.equal(mainSection.blocks.title.settings.fontSize, 48);
      assert.equal(mainSection.blocks.accordion.settings.source, 'metafield.product.custom.fabric_care');
      assert.ok(mainSection.block_order.indexOf('rating') < mainSection.block_order.indexOf('title'));
      assert.ok(!JSON.stringify(publicReviews).includes('private-buyer@example.test'));
      await editor.goto(origin + '/shop/' + store.slug + '/products/canvas-tote');
      assert.deepEqual(await editor.getByRole('heading', { name: 'Canvas tote', exact: true }).evaluate(titleDesign), expectedTitleDesign);
      await editor.locator('[data-product-gallery="stacked"]').waitFor();
      assert.equal(await editor.locator('[data-product-preview-block]').count(), 0);
      await editor.locator('[data-inline-quantity] [data-product-inline="purchase"]').waitFor();
      assert.ok((await editor.getByRole('link', { name: 'Shop gift cards', exact: true }).getAttribute('href')).endsWith('/products/linen-shirt'));
      const info = editor.locator('.ssc-pdp-info');
      const rating = info.getByRole('img', { name: '4 out of 5 stars' });
      await rating.waitFor();
      assert.ok(await rating.evaluate(element => Boolean(element.compareDocumentPosition(element.closest('.ssc-pdp-info').querySelector('h1')) & Node.DOCUMENT_POSITION_FOLLOWING)));
      await editor.getByRole('heading', { name: 'Customer reviews', exact: true }).waitFor();
      await editor.getByRole('heading', { name: 'You may also like', exact: true }).waitFor();
      await editor.getByText('Fabric care', { exact: true }).click();
      await editor.getByText('Spot clean the canvas.', { exact: true }).waitFor();
      const reviewSection = editor.locator('#product-reviews');
      await reviewSection.getByRole('button', { name: 'Write a review', exact: true }).click();
      await reviewSection.getByLabel('Email address', { exact: true }).fill('storefront-review@example.test');
      await reviewSection.getByLabel('Review title', { exact: true }).fill('Review from the storefront');
      await reviewSection.getByLabel('Review', { exact: true }).fill('This review should wait for moderation.');
      await reviewSection.getByRole('button', { name: 'Submit review', exact: true }).click();
      await editor.getByText('Your review was submitted for moderation.', { exact: true }).waitFor();
      const submitted = await sql('select status from store_app_records where store_id=$1 and title=$2', storeId, 'Review from the storefront');
      assert.equal(submitted.status, 'pending');
      await editor.reload();
      assert.equal(await editor.getByText('Review from the storefront', { exact: true }).count(), 0);
      await editor.getByRole('link', { name: /Linen shirt/ }).click();
      await editor.setViewportSize({ width: 390, height: 844 });
      const publishedOptions = editor.locator('[data-picker-style="pills"]');
      await publishedOptions.getByRole('button', { name: 'M', exact: true }).click();
      assert.match(await editor.locator('.ssc-pdp-price').textContent(), /49\.00/);
      assert.equal(await publishedOptions.getByRole('button', { name: 'L', exact: true }).isDisabled(), true);
      await editor.getByRole('img', { name: '0 out of 5 stars' }).first().waitFor();
      await editor.getByText('No published reviews yet.', { exact: true }).waitFor();
      await editor.getByText('Fabric care', { exact: true }).click();
      await editor.getByText('Wash cold and air dry.', { exact: true }).waitFor();
      const storeBase = origin + '/shop/' + store.slug;
      const catalogUrl = storeBase + '/products?q=Linen';
      await editor.goto(catalogUrl);
      await editor.getByRole('link', { name: 'Linen shirt', exact: true }).click();
      await editor.waitForURL(storeBase + '/products/linen-shirt');
      await editor.getByRole('link', { name: 'Continue shopping', exact: true }).click();
      await editor.waitForURL(catalogUrl);

      const direct = await context.newPage();
      try {
        await direct.goto(storeBase + '/products/canvas-tote');
        await direct.getByRole('link', { name: 'Continue shopping', exact: true }).click();
        await direct.waitForURL(storeBase + '/products');
      } finally {
        await direct.close();
      }
      console.log('Product sections, empty blocks, return navigation, variant picker, and publishing passed.');
    } finally {
      await editor.close();
    }
  }
  if (process.env.CATALOG_WORKSPACE) {
    const extra = await request(base + '/products', { title: 'Linen shirt', priceCents: 4500, status: 'active', quantity: 5 });
    const catalog = await context.newPage();
    await catalog.setViewportSize({ width: 1440, height: 900 });
    catalog.setDefaultTimeout(12000);
    try {
      await catalog.goto(origin + '/collections');
      const collectionSearch = catalog.getByRole('searchbox', { name: 'Search collections' });
      await collectionSearch.fill('unknown collection');
      await catalog.getByText('No collections found', { exact: true }).waitFor();
      await collectionSearch.fill('Field notes');
      await catalog.getByRole('link', { name: 'Field notes', exact: true }).click();
      await catalog.getByText('Browse products', { exact: true }).click();
      await catalog.getByRole('checkbox', { name: 'Canvas tote', exact: true }).check();
      await catalog.getByRole('checkbox', { name: 'Linen shirt', exact: true }).check();
      await catalog.getByRole('button', { name: 'Move Linen shirt up', exact: true }).click();
      await catalog.getByRole('button', { name: 'Save collection', exact: true }).click();
      await catalog.getByText('Collection saved.', { exact: true }).waitFor();
      const collection = await request(base + '/collections/' + collectionId);
      assert.deepEqual(collection.products.map(product => product.id), [extra.id, productId]);
      if (process.env.CAPTURE) await catalog.screenshot({ path: join(output, 'collection-desktop.png') });

      await catalog.goto(origin + '/products/' + productId);
      await catalog.getByRole('button', { name: 'Manage variants', exact: true }).click();
      await catalog.getByRole('button', { name: 'Add option', exact: true }).click();
      await catalog.getByRole('textbox', { name: 'Option name', exact: true }).fill('Color');
      await catalog.getByRole('textbox', { name: 'Option values', exact: true }).fill('Black, White, Navy');
      await catalog.getByRole('button', { name: 'Generate variants', exact: true }).click();
      await catalog.getByRole('combobox', { name: 'Group by' }).selectOption('Color');
      await catalog.getByRole('searchbox', { name: 'Search variants' }).fill('White');
      await catalog.getByRole('checkbox', { name: 'Select visible variants' }).check();
      await catalog.getByRole('button', { name: 'Bulk edit', exact: true }).click();
      await catalog.getByRole('spinbutton', { name: 'New value', exact: true }).fill('42.50');
      await catalog.getByRole('button', { name: 'Apply to 1', exact: true }).click();
      await catalog.getByRole('searchbox', { name: 'Search variants' }).fill('');
      await catalog.getByRole('button', { name: 'Save', exact: true }).click();
      await catalog.getByText('Product saved.', { exact: true }).waitFor();
      const product = await request(base + '/products/' + productId);
      assert.equal(Number(product.variants.find(variant => variant.options.Color === 'White')?.price_cents), 4250);
      assert.equal(Number(product.variants.find(variant => variant.options.Color === 'Black')?.price_cents), 2900);
      if (process.env.CAPTURE) await catalog.screenshot({ path: join(output, 'variants-desktop.png') });
      const selectAll = catalog.getByRole('checkbox', { name: 'Select visible variants' });
      const deleteVariants = catalog.getByRole('button', { name: 'Delete selected', exact: true });
      await selectAll.check();
      assert.equal(await deleteVariants.isDisabled(), true);
      await selectAll.uncheck();
      await catalog.getByRole('checkbox', { name: 'Select White', exact: true }).check();
      await catalog.getByRole('checkbox', { name: 'Select Navy', exact: true }).check();
      await deleteVariants.click();
      assert.equal(await catalog.getByRole('checkbox', { name: 'Select White', exact: true }).count(), 0);
      await Promise.all([
        catalog.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/products/' + productId),
        catalog.getByRole('button', { name: 'Save', exact: true }).click(),
      ]);
      const saved = await request(base + '/products/' + productId);
      assert.deepEqual(saved.variants.map(variant => variant.options.Color), ['Black']);

      const disposable = await request(base + '/products', { title: 'Temporary listing', priceCents: 100, status: 'draft' });
      await catalog.goto(origin + '/products');
      const row = catalog.getByRole('row').filter({ hasText: 'Temporary listing' });
      const deleteProduct = row.getByRole('button', { name: 'Delete Temporary listing', exact: true });
      await deleteProduct.locator('svg').waitFor();
      assert.equal(await row.getByText(/^(Manage|Add) image$/).count(), 0);
      assert.equal(await deleteProduct.locator('svg').count(), 1);
      catalog.once('dialog', dialog => dialog.dismiss());
      await deleteProduct.click();
      await row.waitFor();
      catalog.once('dialog', dialog => dialog.accept());
      await deleteProduct.click();
      await row.waitFor({ state: 'detached' });
      assert.equal(await sql('select id from products where id=$1', disposable.id), undefined);
      console.log('Catalog edits, bulk variant removal, and product trash controls passed.');
    } finally {
      await catalog.close();
    }
  }
  if (process.env.WORKSPACE_SCROLL) {
    await sql("insert into platform_error_logs (severity,source,method,route,message,suggested_fix) select 'error','platform','GET','/test','Seed error ' || i,'Check the test fixture' from generate_series(1,120) as i");
    await sql("insert into products (store_id,title,handle,status) select $1,'Fixture product ' || i,'fixture-product-' || i,'active' from generate_series(1,25) as i", storeId);
    await checkResultsScrolling(context, origin);
  }
  if (process.env.SETTINGS_WORKSPACE) {
    const zone = await request(base + '/shipping/zones', { name:'West region', active:false, countryCodes:['JM'], regions:['Westmoreland'] });
    const rate = await request(base + '/shipping/zones/' + zone.id + '/rates', {
      name:'Island delivery', rateType:'flat', priceCents:5500, minOrderCents:null, maxOrderCents:null,
      minWeightGrams:null, maxWeightGrams:null, deliveryEstimate:'Two days', active:true,
    });
    await checkMerchantSettings(context, origin, zone.id, rate.id, domainId);
  }
  if (process.env.LINK_AUDIT) {
    await sql("update collections set status='active' where id=$1", collectionId);
    await sql("insert into collection_products(store_id,collection_id,product_id) values ($1,$2,$3)", storeId, collectionId, productId);
    await request(base+'/pages', { handle:'draft-story', title:'Draft story', body:'Available only in the theme editor.' });
    const store = await sql('select slug from stores where id=$1', storeId);
    await checkStorefrontRoutes(context, origin, store.slug, routes.filter(route=>route.key!=='/[module]').map(route=>route.url), async () => {
      await sql("update storefronts set published=draft, published_at=now() where store_id=$1", storeId);
    });
  }
  if (!process.env.ONLY || process.env.REGISTRATION) {
    await checkLanding(context, origin);
    await checkRegistration(context, origin, output);
  }
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message.slice(0,160)));
  page.on('response',r=>{if(r.status()>=400 && !r.url().endsWith('unknown-module')) errors.push(r.status()+' '+new URL(r.url()).pathname)});
  const results=[];
  for(const {key,url,expected} of routes){
    if(process.env.ONLY && !new RegExp(process.env.ONLY).test(key)) continue;
    errors.length=0;
    const row={key,issues:[]};
    results.push(row);
    try{
      await page.setViewportSize({width:320,height:780});
      const response=await page.goto(origin+url,{waitUntil:'load',timeout:25000});
      const fallback=key==='/[module]';
      if(expected!==url) await page.waitForURL(origin+expected,{timeout:5000});
      const main=page.locator('main').first();
      // The initial response can be the streaming loading state.
      if (fallback) await page.getByText(/404|not found/i).first().waitFor({timeout:5000});
      else await main.locator('h1,h2').first().waitFor({state:'attached',timeout:5000});
      const body=await page.locator('body').innerText();
      if(fallback){
        assert.match(body,/404|not found/i);
        row.heading='404';
      }else{
        if(page.url()!==origin+expected || response.status()>=400) row.issues.push(response.status()+' '+page.url());
        row.heading=(await main.locator('h1').count()?await main.locator('h1').first().textContent():await main.locator('h2').first().textContent({timeout:1200}).catch(()=>''))||body.slice(-65);
        assert.equal(row.heading,headings[key]);
        const notices=await main.locator('[role=alert]:visible').allInnerTexts();
        page.setDefaultTimeout(3500);
        if(key==='/settings/payments/paypal/callback'){
          assert.ok(notices.some(n=>n.includes('permission_not_granted')));
        }else if(notices.length)row.issues.push(...notices.map(n=>n.slice(0,120)));
        if(key!=='/online-store/editor' && !key.startsWith('/settings')){
          const admin=key.startsWith('/admin');
          if (admin) {
            await page.getByRole('button',{name:'Search workspace'}).click();
            const dialog=page.getByRole('dialog',{name:'Workspace search'});
            await dialog.getByRole('searchbox').fill('Merchants');
            await dialog.locator('a[href="/admin/merchants"]').waitFor();
            await dialog.getByRole('button',{name:'Close search'}).click();
            await dialog.waitFor({state:'hidden'});
          } else {
            const search=page.getByRole('combobox',{name:'Search workspace'});
            await search.fill('Orders');
            const suggestions=page.getByRole('listbox',{name:'Search suggestions'});
            await suggestions.locator('a[href="/orders"]').waitFor();
            await search.press('Escape');
            await suggestions.waitFor({state:'hidden'});
          }
          const menu=page.getByRole('button',{name:admin?'Open admin navigation menu':'Open main navigation menu'});
          const panel=page.locator('[id="'+await menu.getAttribute('aria-controls')+'"]');
          await menu.click();
          await panel.waitFor();
          assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().right<=innerWidth && el.getBoundingClientRect().left>=0),'Mobile menu outside viewport');
          await page.keyboard.press('Escape');
          await panel.waitFor({state:'hidden'});
        }
        if(/application error|couldn.t load|could not be loaded|unexpected error|404:|this page could not be found/i.test(body))row.issues.push(body.slice(-150));
        await checkMenus(page, key);
        for(const width of [320,360,390,768,1024,1280,1440]){
          await page.setViewportSize({width,height:840});
          await page.waitForTimeout(55);
          const defects=await page.evaluate(()=>{
            const w=document.documentElement.clientWidth;
            const notes=[];
            if(document.documentElement.scrollWidth>w)notes.push('document '+document.documentElement.scrollWidth);
            for(const e of document.querySelectorAll('main,header,main form,main .snap-card,main .snap-page-header,main input,main select,main button,main a')){
              const r=e.getBoundingClientRect();
              if(!r.width||r.width<3||e.closest('.sr-only'))continue;
              const clipped=['MAIN','HEADER','FORM','SECTION'].includes(e.tagName)&&e.scrollWidth>e.clientWidth+3&&getComputedStyle(e).overflowX==='visible';
              if(!clipped&&r.left>=-1&&r.right<=w+1)continue;
              let p=e.parentElement;
              while(p&&p!==document.body&&!['auto','scroll'].includes(getComputedStyle(p).overflowX))p=p.parentElement;
              if(p!==document.body)continue;
              notes.push(e.tagName+' '+(e.innerText||e.className).slice(0,28).replaceAll('\n',' ')+' '+Math.round(r.right)+'/'+e.scrollWidth);
              if(notes.length>=3)break;
            }
            for(const bar of document.querySelectorAll('.snap-filters')){
              const controls=[...bar.children].filter(el=>el.getBoundingClientRect().width>0);
              for(const [index,control] of controls.entries()){
                const box=control.getBoundingClientRect();
                if(control.matches('.snap-query') && box.width<Math.min(185,bar.clientWidth-32)) notes.push('collapsed search field');
                if(control.matches('button') && (box.height>50 || box.width>180 || control.scrollWidth>control.clientWidth+1)) notes.push('filter action sizing');
                if(box.left<0 || box.right>w+1 || control.scrollWidth>control.clientWidth+2) notes.push('filter overflow');
                for(const other of controls.slice(index+1)){
                  const b=other.getBoundingClientRect();
                  if(Math.min(box.bottom,b.bottom)>Math.max(box.top,b.top)+1 && Math.min(box.right,b.right)>Math.max(box.left,b.left)+1) notes.push('overlapping filters');
                }
                for(const icon of control.querySelectorAll('svg')){
                  const field=control.querySelector('input:not([type=hidden]),select');
                  if(!field)continue;
                  const edge=field.getBoundingClientRect().left+parseFloat(getComputedStyle(field).paddingLeft);
                  if(icon.getBoundingClientRect().right+3>edge) notes.push('icon overlapping field text');
                }
              }
            }
            return notes;
          });
          if(defects.length)row.issues.push([width,...defects]);
          if(width===320 && (defects.length||process.env.CAPTURE))await page.screenshot({path:join(output,key.slice(1).replaceAll('/','-')+'.png')});
        }
        await page.setViewportSize({width:320,height:780});
        if (['/products','/orders','/customers','/help-support'].includes(key)) {
          if (key === '/help-support') await page.goto(origin + '/help');
          const form = main.locator('form.snap-filters').first();
          const query = form.locator('input[name=q]');
          await query.fill('sample');
          if (key === '/products') await form.locator('select[name=status]').selectOption('active');
          await form.getByRole('button', { name: key === '/products' ? 'Filter' : 'Search', exact:true }).tap();
          await page.waitForURL(url => url.searchParams.get('q') === 'sample');
          assert.equal(await query.inputValue(), 'sample');
          if (key === '/products') assert.equal(new URL(page.url()).searchParams.get('status'), 'active');
        }
        if(key==='/admin/merchants'){
          await main.locator('input[name=q]').fill('no-results');
          await main.getByRole('button',{name:'Search',exact:true}).click();
          await main.getByText('No matching merchants.').waitFor();
          await main.locator('input[name=q]').fill(email);
          await main.getByRole('button',{name:'Search',exact:true}).click();
          await main.getByRole('link',{name:'Manage',exact:true}).click();
          await page.waitForURL(origin+'/admin/merchants/'+owner);
        }
        if(key==='/apps/installed'){
          await main.locator('summary').first().click();
          await main.getByRole('button',{name:'Pause app'}).waitFor();
          await main.locator('summary').first().click();
          await main.getByRole('link',{name:'Settings',exact:true}).click();
          await page.waitForURL(origin+'/apps/'+appSlug+'/settings');
        }
        if(key==='/online-store/editor'){
          const hero=page.locator('.ssc-hero:not(.ssc-hero-has-image) .ssc-hero-copy').first();
          assert.notEqual(await hero.evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
        }
        if(key==='/analytics/live-view'){
          await page.getByRole('button',{name:'Pause live updates'}).click();
          await page.getByRole('button',{name:'Resume live updates'}).click();
        }
        if(key==='/products/new'||key==='/products/[productId]'){
          const rail=main.getByRole('region',{name:'Variant details'});
          assert.ok(await rail.evaluate(el=>{el.scrollLeft=el.scrollWidth; return el.scrollLeft>0&&document.documentElement.scrollWidth===window.innerWidth}));
        }
        if(key==='/settings/brand'){
          const input=main.locator('input[name=brand_display_name]');
          await input.fill('Kingston Studio');
          await main.getByRole('button',{name:'Save settings'}).click();
          await main.getByText('Settings saved.',{exact:true}).waitFor();
          await page.reload();
          assert.equal(await input.inputValue(),'Kingston Studio');
          row.saved='Kingston Studio';
        }
        if(['/products/new','/products/[productId]','/collections/new','/collections/[collectionId]'].includes(key)){
          const collection=key.startsWith('/collections');
          const title=key.endsWith('/new')?'Summer edition':'Winter edition';
          await main.locator('input[name=title]').fill(title);
          await main.getByRole('button',{name:collection?'Save collection':'Save',exact:true}).click();
          if(key.endsWith('/new')) await page.waitForURL(/\/(products|collections)\/[0-9a-f-]{36}$/, {timeout:8000});
          else await main.getByText(collection?'Collection saved.':'Product saved.',{exact:true}).waitFor();
          const saved=await sql('select id from '+(collection?'collections':'products')+' where store_id=$1 and title=$2',storeId,title);
          assert.ok(saved,await main.innerText().then(s=>s.slice(0,220)));
          await page.goto(origin+(collection?'/collections/':'/products/')+saved.id);
          assert.equal(await page.locator('main input[name=title]').inputValue(),title);
          row.saved=title;
        }
        if(key==='/admin/announcements'){
          await main.locator('input[name=title]').fill('Local test notice');
          await main.locator('textarea[name=message]').fill('Check your shipping settings.');
          await main.getByRole('button',{name:'Create announcement'}).click();
          await main.getByText('Local test notice',{exact:true}).first().waitFor();
          await page.reload();
          await main.getByText('Local test notice',{exact:true}).first().waitFor();
          row.saved='Local test notice';
        }
      }
    }catch(e){row.issues.push(e.message.slice(0,200)); console.error(e.stack?.slice(0,700))}
    row.issues.push(...new Set(errors));
    console.log(JSON.stringify(row));
    await writeFile(join(output,'results.json'),JSON.stringify(results,null,2));
  }
  assert.ok(results.length || process.env.LINK_AUDIT || process.env.SETTINGS_WORKSPACE || process.env.WORKSPACE_SCROLL || process.env.PRODUCT_TEMPLATE_WORKSPACE || process.env.PRODUCT_SWATCH_WORKSPACE || process.env.EDITOR_MOBILE_LAYOUT || process.env.APP_INSTALL_WORKSPACE || process.env.ORDER_ACTIONS_WORKSPACE || process.env.PAYMENT_PROVIDERS_WORKSPACE || process.env.PLAN_PAYMENT_WORKSPACE || process.env.SUPPORT_CHAT_WORKSPACE,'No matching routes');
  assert.equal(results.filter(r=>r.issues.length).length,0);
  if (process.env.EDITOR_ELEMENTS) {
    const { checkEditorElements } = await import('./store-editor-interactions.mjs');
    const { slug: storeSlug } = await sql('select slug from stores where id=$1', storeId);
    await checkEditorElements(page, origin, storeSlug);
  }
}finally{
  await browser?.close();
  next?.kill();
  auth.close();
  await t.app.close();
  await t.db.destroy();

}
