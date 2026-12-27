import assert from 'node:assert/strict';
import { join } from 'node:path';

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
