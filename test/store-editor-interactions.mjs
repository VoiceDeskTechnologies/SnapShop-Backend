import assert from 'node:assert/strict';

// Uses the isolated store seeded by browser-workspaces.mjs.
export async function checkEditorElements(page, origin, slug) {
  page.setDefaultTimeout(10000);
  await page.setViewportSize({width:1440,height:900});
  await page.goto(origin + '/online-store/editor');
  const panel = page.locator('#editor-panel');
  const insert = async name => {
    await page.locator('.ssc-editor-rail').getByRole('button',{name:'Elements'}).click();
    await panel.getByLabel('Search elements').fill(name);
    await panel.getByRole('button',{name:'Add to page'}).click();
  };
  try {
    await insert('Menu');
    await panel.getByRole('button',{name:'Add link',exact:true}).click();
    await panel.getByLabel('Link label',{exact:true}).last().fill('Our story and store locations');
    await panel.getByRole('combobox',{name:/Destination/}).last().selectOption('__custom');
    await panel.getByLabel('Custom link',{exact:true}).last().pressSequentially('/pages/story');
    await page.locator('main .ssc-page-menu').getByText('Our story and store locations').waitFor();
    await insert('Scrolling announcement');
    const message = panel.getByLabel('Announcement text');
    for (const text of ['Hi', 'Free shipping on all orders this weekend. '.repeat(14), 'Free shipping']) {
      await message.fill(text);
      await page.waitForFunction(text => {
        const track = document.querySelector('main .ssc-ticker-track');
        if (!track || track.firstElementChild.textContent !== text) return false;
        const sample = track.firstElementChild.getBoundingClientRect().width;
        return sample > 0 && track.children.length === 2 * Math.ceil(track.parentElement.getBoundingClientRect().width / sample);
      },text);
    }
    await panel.getByLabel('Scroll duration (seconds)').fill('7');
    await page.getByRole('button',{name:'Publish',exact:true}).click();
    await page.getByText('Storefront published.',{exact:true}).first().waitFor({timeout:18000});
    await page.reload();
    await page.locator('main .ssc-page-menu').getByText('Our story and store locations').waitFor();
    await page.goto(origin + '/shop/' + slug);
    const menu = page.locator('.ssc-page-menu');
    assert.equal(await menu.getByText('Our story and store locations').getAttribute('href'), '/shop/'+slug+'/pages/story');
    const track = page.locator('.ssc-ticker-track').first();
    await track.waitFor();
    assert.equal(await track.evaluate(el=>getComputedStyle(el).animationDuration),'7s');
    for (const width of [320,390,768,1440,1920]) {
      await page.setViewportSize({width,height:840});
      await page.waitForFunction(() => {
        const rail = document.querySelector('.ssc-ticker-track');
        return rail.offsetWidth >= 2 * rail.parentElement.clientWidth;
      });
      await track.evaluate(el=>{
        if (document.documentElement.scrollWidth > innerWidth) throw Error('Page overflow');
        const box = el.parentElement.getBoundingClientRect();
        const animation = el.getAnimations()[0];
        animation.pause();
        for (const seconds of [1,4,18,60,120]) {
          el.style.setProperty('--ssc-scroll-duration', seconds+'s');
          if (getComputedStyle(el).animationDuration !== seconds+'s') throw Error('Duration ignored');
          for (const phase of [0,0.25,0.5,0.75,0.99999]) {
            animation.currentTime = phase * seconds * 1000;
            const rail = el.getBoundingClientRect();
            if (rail.left > box.left + 1 || rail.right < box.right - 1) throw Error('Empty announcement edge');
          }
          const repeat = el.children[el.children.length/2].getBoundingClientRect();
          if (Math.abs(repeat.left - box.left) > 1) throw Error('Announcement loop jumps');
        }
      });
    }
    await page.setViewportSize({width:320,height:740});
    await menu.evaluate(el=>{
      if (el.scrollWidth <= el.clientWidth) throw Error('Expected a swipeable menu at 320px');
      el.scrollLeft = el.scrollWidth;
      if (!el.scrollLeft || document.documentElement.scrollWidth > innerWidth) throw Error('Menu is not independently scrollable');
    });
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await track.locator('.ssc-ticker-message:visible').count(),1);
    console.log('Editor menu, publication and continuous announcement checks passed');
  } catch (error) {
    console.error('Editor status', (await page.locator('body').innerText()).slice(0,650));
    throw error;
  }
}
