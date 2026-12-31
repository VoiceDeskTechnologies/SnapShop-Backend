import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function checkStorefrontRoutes(context, origin, slug, workspacePaths, publishStore) {
  const draftStore = await context.request.get(`${origin}/shop/${slug}`);
  assert.ok(draftStore.status() === 404 || /This page is unavailable|NEXT_HTTP_ERROR_FALLBACK;404/.test(await draftStore.text()),
    'Expected the test store to be unpublished');
  const page = await context.newPage();
  try {
    const editorUrl = origin + '/online-store/editor';
    await page.goto(editorUrl);
    const frame = page.frameLocator('iframe[src="/theme-editor-preview"]');
    const choose = async choice => {
      await page.locator('.ssc-page-picker > button').click();
      const picker = page.getByRole('listbox', { name: 'Choose storefront page' });
      await picker.getByRole('searchbox').fill(choice);
      await picker.getByRole('option').filter({ has: page.getByText(choice, { exact: true }) }).click();
    };
    for (const [choice, heading] of [
      ['Products', 'Products'], ['Canvas tote', 'Canvas tote'], ['Collections', 'Collections'],
      ['Field notes', 'Field notes'], ['Shopping bag', 'Your bag'], ['Checkout', 'Payment'],
      ['Shipping', 'Where should we send it?'], ['Draft story', 'Draft story'],
      ['Password page', 'Opening soon'], ['404 page', 'This page is unavailable.'],
      ['Homepage', null],
    ]) {
      await choose(choice);
      await frame.getByRole('heading', heading ? { name: heading } : { level: 1 }).first().waitFor({ timeout: 15000 });
      assert.equal(page.url(), editorUrl, choice + ' should stay in the editor');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = page.locator('#editor-panel');
    const editAppearance = async (choice, text) => {
      await choose(choice);
      const design = panel.locator('details').filter({ has: page.getByText('Page design', { exact: true }) });
      if (!(await design.getByLabel('Color scheme').isVisible())) await design.getByText('Page design', { exact: true }).click();
      await design.getByLabel('Color scheme').selectOption('preset:midnight-plum');
      await design.getByLabel('Content width').selectOption('narrow');
      await design.getByLabel('Page introduction').fill(text);
      await frame.getByText(text, { exact: true }).waitFor();
    };
    await editAppearance('Search', 'Find your next favourite');
    await panel.getByRole('button', { name: 'Below page content' }).click();
    await panel.getByRole('button', { name: 'Add section' }).click();
    await panel.getByLabel('Search elements').fill('rich text');
    await panel.getByRole('button', { name: 'Add to page' }).first().click();
    await frame.getByRole('heading', { name: 'Our story' }).waitFor();
    await editAppearance('404 page', 'Let?s find the right page');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText('Storefront published.', { exact: true }).first().waitFor({ timeout: 20000 });
    await page.reload();
    await choose('Search');
    await frame.getByText('Find your next favourite', { exact: true }).waitFor();
    await frame.getByRole('heading', { name: 'Our story' }).waitFor();
  } finally {
    await page.close();
  }

  await publishStore();
  const storefrontBase = '/shop/' + slug;
  const publicPaths = [
    '/', '/pricing', '/help', '/legal/terms', '/legal/privacy', '/theme-demos/fashion-snapshop',
    '/theme-demos/fashion-snapshop/products', '/theme-demos/fashion-snapshop/collections',
    '/theme-demos/fashion-snapshop/collections/women', '/theme-demos/fashion-snapshop/collections/men',
    '/theme-demos/fashion-snapshop/cart', '/theme-demos/fashion-snapshop/shipping',
    '/theme-demos/fashion-snapshop/search?q=dress',
    ...['', '/products', '/products/canvas-tote', '/collections', '/collections/field-notes', '/cart', '/search',
      '/about', '/faq', '/contact', '/terms', '/privacy', '/returns', '/password'].map(path => storefrontBase + path),
  ];
  const anonymous = await context.browser().newContext();
  try {
    for (const path of publicPaths) {
      const response = await anonymous.request.get(origin + path, { maxRedirects: 0 });
      assert.equal(response.status(), 200, path + ' should be publicly accessible');
    }
    const storefront = await anonymous.newPage();
    try {
      for (const [path, title] of [
        ['/products', 'Shop all styles'],
        ['/collections/field-notes', 'Field notes'],
        ['/search?q=tote', 'Search'],
      ]) {
        await storefront.goto(origin + storefrontBase + path);
        await storefront.getByRole('heading', { level: 1, name: title }).waitFor({ timeout: 10000 });
      }
      const intro = storefront.getByText('Find your next favourite', { exact: true });
      await intro.waitFor();
      assert.equal(await intro.locator('..').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(37, 27, 44)');
      assert.ok(await storefront.getByRole('heading', { name: 'Our story' }).evaluate(el => {
        const heading = document.querySelector('main h1');
        return heading && Boolean(heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      }), 'The added search section should follow the search results');
      const missing = await storefront.goto(origin + storefrontBase + '/missing-test-url');
      assert.equal(missing?.status(), 404);
      await storefront.getByText('Let?s find the right page', { exact: true }).waitFor();
    } finally {
      await storefront.close();
    }
  } finally {
    await anonymous.close();
  }

  const links = new Set(workspacePaths);
  for (const [index, path] of [...workspacePaths, ...publicPaths].entries()) {
    const response = await context.request.get(origin + path);
    assert.ok(response.ok(), `${path} returned ${response.status()}`);
    const body = await response.text();
    for (const match of body.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
      const url = new URL(match[1].replaceAll('&amp;', '&'), origin);
      if (url.origin !== origin || url.pathname.startsWith('/api/')) continue;
      links.add(url.pathname + url.search);
    }
    if (path.startsWith('/theme-demos/')) {
      for (const match of body.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
        const url = new URL(match[1].replaceAll('&amp;', '&'), origin);
        if (url.origin === origin && (url.pathname.startsWith('/theme-assets/') || url.pathname.includes('/image/'))) links.add(url.pathname);
      }
    }
    if (index % 20 === 0) process.stdout.write(`Scanned ${index + 1} route pages\n`);
  }
  const broken = [];
  for (const path of links) {
    const response = await context.request.get(origin + path);
    if (response.status() === 404 || response.headers()['content-type']?.includes('text/html') &&
      /<h1[^>]*>This page is unavailable\.<\/h1>|That settings section was not found\.|Application error: a server-side exception|Attempted to call .* from the server/.test(await response.text())) broken.push(path);
  }
  assert.deepEqual(broken, [], 'Broken local links in seeded workspaces and public pages');
  process.stdout.write(`Draft page switching passed on an unpublished store. Checked ${links.size} local destinations.\n`);
}

async function checkControls(container) {
  const clipped = await container.locator('input:visible, select:visible, button:visible, a:visible').evaluateAll(nodes =>
    nodes.filter(node => {
      const rect = node.getBoundingClientRect();
      const bounds = node.closest('section')?.getBoundingClientRect();
      return rect.left < Math.max(0, bounds?.left ?? 0) - 1 ||
        rect.right > Math.min(innerWidth, bounds?.right ?? innerWidth) + 1;
    }).map(node => node.name || node.textContent.trim()));
  assert.deepEqual(clipped, [], 'Clipped controls: ' + clipped.join(', '));
}

export async function checkLanding(context, origin) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const cookies = await context.cookies();
  try {
    await context.clearCookies();
    await page.setViewportSize({ width: 1280, height: 720 });
    let pricingRequests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/public/plans') pricingRequests++;
    });
    await page.goto(origin + '/');
    await page.locator('main input[type=email]').first().fill('merchant@example.test');
    await page.locator('a[href="/login"]:visible').first().click();
    await page.locator('input[name=password]').waitFor();
    assert.equal(pricingRequests, 0, 'Pricing requested during first paint or navigation to login');
    await page.goto(origin + '/');
    await page.locator('#pricing').scrollIntoViewIfNeeded();
    await page.locator('#pricing h3').first().waitFor();
    assert.equal(pricingRequests, 1, 'Expected a single catalog request when pricing became visible');
  } finally {
    await page.close();
    await context.addCookies(cookies);
  }
}

export async function checkRegistration(context, origin, output) {
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  try {
    await page.goto(origin + '/register');
    await page.setViewportSize({width:320,height:680});
    await checkControls(page.locator('main'));
    if (process.env.CAPTURE) await page.screenshot({path: join(output, 'register-phone.png'), fullPage: true});
    await page.locator('[name=heardAboutUs]').selectOption('Other');
    await page.locator('[name=heardAboutOther]').fill('A local business');
    await page.locator('#registration-country').selectOption('JM');
    await page.locator('[name=email]').fill('long-address-on-a-phone@example.test');
    for (const width of [320, 360, 375, 390, 430, 768, 1024, 1440]) {
      await page.setViewportSize({width, height: 680});
      await checkControls(page.locator('main'));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.setViewportSize({width:320, height:530});
    await page.route('**/api/auth/email-status', route => route.fulfill({json:{exists:false}}));
    await page.goto(origin + '/');
    await page.locator('#start-building-email').fill('registration@example.test');
    await page.getByRole('button',{name:'Start free',exact:true}).first().tap();
    const dialog = page.getByRole('dialog');
    for (const value of ['Casey Lane','Casey Studio']) {
      await dialog.locator('input').first().fill(value);
      await dialog.getByRole('button',{name:'Continue'}).tap();
    }
    await dialog.locator('#signup-country').selectOption('JM');
    await dialog.getByPlaceholder('Address',{exact:true}).fill('12 Main Street');
    await dialog.getByPlaceholder('City',{exact:true}).fill('Kingston');
    await checkControls(dialog);
    await dialog.getByRole('button',{name:'Continue'}).tap();
    await dialog.getByRole('button',{name:'Create my account'}).waitFor();
    await checkControls(dialog);
    console.log('Registration layout and signup steps passed');
  } finally {
    await page.close();
  }
}

export async function checkMenus(page, key) {
  if (key === '/online-store/editor') {
    const picker = page.locator('.ssc-page-picker button[aria-haspopup]');
    await picker.tap();
    await page.getByRole('listbox').waitFor();
    await page.touchscreen.tap(5, 200);
    await page.getByRole('listbox').waitFor({state:'hidden'});
    return;
  }
  if (key !== '/dashboard' && key !== '/admin') return;
  const account = page.locator('header summary[aria-label="Account menu"]');
  const store = page.locator('header summary[aria-label^="Store menu"]');
  const open = page.locator('header details[open]');
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({width, height:660});
    const activate = element => width === 1440 ? element.click() : element.tap();
    const outside = () => width === 1440 ? page.mouse.click(252, 72) : page.touchscreen.tap(width === 320 ? 4 : 252, width === 320 ? 650 : 72);
    await activate(account);
    await open.getByText('Account settings').waitFor();
    await checkControls(open);
    if (key === '/dashboard') {
      await activate(store);
      await open.getByText('Add store').waitFor();
      await checkControls(open);
      assert.equal(await open.count(), 1);
      await activate(open.getByText('Your stores'));
      assert.equal(await open.count(), 1);
      await outside();
      await open.waitFor({state:'hidden'});
      await activate(account);
      await open.waitFor();
    }
    await outside();
    await open.waitFor({state:'hidden'});
    await activate(account);
    await open.waitFor();
    await page.keyboard.press('Escape');
    await open.waitFor({state:'hidden'});
    assert.ok(await account.evaluate(el => document.activeElement === el));
    if (key === '/dashboard') {
      const mobile = width < 768;
      if (mobile) await page.getByRole('button',{name:'Open main navigation menu'}).tap();
      if (width === 1440) await page.getByRole('button',{name:'Collapse navigation'}).click();
      const nav = page.getByRole('navigation',{name:mobile?'Main (mobile)':'Main',exact:true});
      await activate(nav.getByRole('button',{name:'Products'}));
      await nav.getByRole('link',{name:'Collections'}).waitFor();
      await outside();
      await nav.getByRole('link',{name:'Collections'}).waitFor({state:'hidden'});
    }
  }
  await page.setViewportSize({width:320,height:780});
}


export async function checkMerchantSettings(context, origin, zoneId, rateId, domainId) {
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/settings');
    const name = page.getByRole('textbox', { name: 'Store name', exact: true });
    const original = await name.inputValue();
    await name.fill('Discard this draft');
    const bar = page.getByLabel('Unsaved settings');
    await bar.getByRole('button', { name: 'Discard', exact: true }).click();
    assert.equal(await name.inputValue(), original);
    await name.fill('Kingston Workshop');
    await page.getByLabel('Store country or region').selectOption('JM');
    await bar.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Settings saved.', { exact: true }).waitFor();
    await bar.waitFor({ state: 'hidden' });
    await page.reload();
    assert.equal(await name.inputValue(), 'Kingston Workshop');
    await page.getByRole('searchbox', { name: 'Search settings' }).fill('Domains');
    await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('link', { name: 'Domains', exact: true }).click();
    await page.getByRole('link', { name: /shop.example.test/ }).click();
    await page.getByText('_snapshop-verification.shop.example.test', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('domain'), domainId);

    await page.goto(origin + '/settings/shipping?zone=' + zoneId);
    await page.getByRole('link', { name: /Island delivery/ }).click();
    await page.waitForURL(url => url.searchParams.get('rate') === rateId);
    await page.getByLabel(/Price \(/).fill('65');
    await bar.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Shipping rate saved.', { exact: true }).waitFor();
    await page.reload();
    assert.equal(await page.getByLabel(/Price \(/).inputValue(), '65');
    await page.goto(origin + '/settings/policies?policy=refund-policy');
    await page.getByRole('button', { name: 'Use template' }).click();
    await bar.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Publish saved draft' }).waitFor();

    await page.setViewportSize({ width: 320, height: 760 });
    const rail = page.getByRole('navigation', { name: 'Settings', exact: true });
    await rail.getByRole('link', { name: 'Policies', exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('nav[aria-label="Settings"]').scrollLeft > 0);
    assert.ok(await rail.evaluate(element => element.scrollWidth > element.clientWidth));
    assert.equal(await rail.getByRole('link', { name: 'Policies', exact: true }).getAttribute('aria-current'), 'page');
    await rail.evaluate(element => { element.scrollLeft = 0; });
    await rail.scrollIntoViewIfNeeded();
    const railBox = await rail.boundingBox();
    const session = await context.newCDPSession(page);
    try {
      const y = Math.round(railBox.y + 20);
      const start = Math.round(railBox.x + railBox.width - 25);
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start, y }] });
      for (const offset of [35, 75, 125, 175]) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start - offset, y }] });
      }
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForFunction(() => document.querySelector('nav[aria-label="Settings"]').scrollLeft > 0);
    } finally {
      await session.detach();
    }
    await page.getByRole('searchbox', { name: 'Search settings' }).fill('General');
    await page.getByRole('link', { name: 'General', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: 'General', exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', { name: 'Close settings' }).click();
    await page.waitForURL(origin + '/dashboard');
    console.log('Merchant settings search, saves, discard, detail views and mobile navigation passed.');
  } finally {
    await page.close();
  }
}

export async function checkResultsScrolling(context, origin) {
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  try {
    const views = [
      { path: '/admin/security?tab=errors', name: 'Errors and warnings results' },
      { path: '/products', name: /Products table/ },
    ];
    for (const width of [390, 1440]) {
      for (const { path, name } of views) {
        await page.setViewportSize({ width, height: 640 });
        await page.goto(origin + path);
        const panel = page.getByRole('region', { name });
        await panel.scrollIntoViewIfNeeded();
        const frame = await panel.boundingBox();
        const element = await panel.elementHandle();
        assert.ok(frame.height <= 360, 'The results panel must cap its height');
        assert.ok(await panel.evaluate(node => node.scrollHeight > node.clientHeight), 'Expected long results');
        const pageOffset = await page.evaluate(() => window.scrollY);
        await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
        await page.mouse.wheel(0, 160);
        await page.waitForFunction(node => node.scrollTop > 0, element);
        assert.equal(await page.evaluate(() => window.scrollY), pageOffset);

        await panel.focus();
        await page.keyboard.press('End');
        await page.waitForFunction(node => node.scrollHeight - node.clientHeight - node.scrollTop < 2, element);
        await page.keyboard.press('Home');
        await page.waitForFunction(node => node.scrollTop === 0, element);
        await element.dispose();

        if (path.includes('tab=errors')) {
          await panel.locator('summary').first().click();
          await panel.getByText('Suggested fix', { exact: true }).first().waitFor();
          assert.equal((await panel.boundingBox()).height, frame.height);
          await page.getByRole('button', { name: 'Filter', exact: true }).waitFor();
          await page.getByRole('link', { name: 'Next', exact: true }).waitFor();
        }
      }
    }
    console.log('Errors & Warnings and the product table scroll within their results panels.');
  } finally {
    await page.close();
  }
}
