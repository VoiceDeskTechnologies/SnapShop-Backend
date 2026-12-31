// Generate a portable, offline gallery from a full CAPTURE=1 run.
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import headings from './workspace-headings.json' with { type: 'json' };

const dir = resolve(process.env.REPORT_DIR || join(tmpdir(), 'snapshop-workspaces'));
const results = JSON.parse(await readFile(join(dir, 'results.json'), 'utf8'));
if (results.length !== Object.keys(headings).length || new Set(results.map(r => r.key)).size !== results.length) {
  throw Error('Run the complete suite with CAPTURE=1 before exporting.');
}
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const cards = [];
for (const {key, heading, issues, saved} of results) {
  if (!Object.hasOwn(headings, key)) throw Error('Unknown page ' + key);
  const fallback = key === '/[module]';
  const admin = key.startsWith('/admin');
  const name = key.slice(1).replaceAll('/', '-');
  const screenshot = fallback ? '' : await readFile(join(dir, name + '.png'), 'base64');
  let detail = 'Workspace search and mobile navigation';
  if (fallback) detail = 'Unknown module returned the missing-page view';
  if (key === '/online-store/editor') detail = 'Full-screen preview and heading contrast without a hero image';
  if (key === '/analytics/live-view') detail += ', pause and resume';
  if (key === '/admin/merchants') detail += ', filter, empty result and merchant details';
  if (key === '/products') detail += ', product search with a status filter';
  if (key === '/orders' || key === '/customers') detail += ', mobile search submission';
  if (key === '/help-support') detail += ', mobile Help Center search';
  if (key === '/apps/installed') detail += ', more actions and app settings';
  if (key.endsWith('paypal/callback')) detail += ', denied consent redirect';
  if (key.startsWith('/dashboard/apps') || ['/settings/staff','/settings/locations','/settings/plan','/settings/navigation','/admin/support/[ticketId]'].includes(key)) detail += ', redirect';
  if (saved) detail += ', saved and reopened “' + saved + '”';
  cards.push(`<article data-role="${admin ? 'admin' : 'merchant'}">
    <div><small>${admin ? 'Administration' : 'Merchant'} · ${issues.length ? 'Review' : 'Passed'}</small>
    <h2>${escape(heading || key)}</h2><code>${escape(key)}</code><p>${escape(detail)}</p>
    ${issues.length ? '<p>'+escape(JSON.stringify(issues))+'</p>' : ''}</div>
    ${screenshot ? '<details><summary>View phone screen</summary><img loading="lazy" width="320" height="840" alt="320 pixel browser screenshot" src="data:image/png;base64,'+screenshot+'"></details>' : ''}
  </article>`);
}
const passed = results.filter(r => !r.issues.length).length;
const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>KwikPages workspace checks</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f7f6f3;color:#272421;font:16px/1.5 system-ui}
header{padding:32px 5%;background:#262321;color:#fff}b{color:#ffa07a}h1{font-size:clamp(28px,4vw,54px);letter-spacing:-.045em;line-height:1.06;margin:18px 0}
header p{max-width:78ch;color:#ece9e5}nav{display:flex;flex-wrap:wrap;gap:10px;margin:24px 5%;align-items:center}
input,select{max-width:100%;min-width:0;font:inherit;border:1px solid #dfdcd7;border-radius:12px;background:white;padding:12px}input{flex:1 1 240px}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:16px;align-items:start;margin:0 5% 60px}
article{background:white;border:1px solid #e5e2de;border-radius:18px;padding:20px;overflow-wrap:anywhere}
h2{font-size:20px;line-height:1.2;margin:10px 0}small{color:#8d3b1f;text-transform:uppercase;letter-spacing:.06em;font-weight:700}
article p{font-size:14px;color:#595450}summary{padding:12px 0;cursor:pointer;border-top:1px solid #eee;font-weight:600}
img{display:block;width:100%;max-width:320px;height:auto;margin:auto;border-radius:8px}
</style>
<header><b>snapshop.</b><h1>${passed} of ${results.length} browser checks passed</h1>
<p>58 merchant and 18 admin page files. Eight settings URLs share one template. The unknown module checks the missing-page response. The other cases cover widths of 320, 360, 390, 768, 1024, 1280 and 1440 pixels.</p>
<p>Local Chrome with sample data, Fastify and in-memory Postgres. The identity service was simulated. Each preview shows the first 840 pixels at phone width. The checks cover selected interactions and exclude real payments, physical devices and live sign-in.</p></header>
<nav><input type="search" aria-label="Find pages" placeholder="Find a page or path"><select aria-label="Workspace"><option value="">Both workspaces</option><option value="merchant">Merchant</option><option value="admin">Administration</option></select><output aria-live="polite"></output></nav>
<main>${cards.join('')}</main>
<script>
const query=document.querySelector('input'),role=document.querySelector('select');
function filter(){
  let visible=0;
  for(const card of document.querySelectorAll('article')){
    card.hidden=!!(role.value&&role.value!==card.dataset.role)||!card.textContent.toLowerCase().includes(query.value.trim().toLowerCase());
    if(!card.hidden)visible++;
  }
  document.querySelector('output').textContent=visible+' cases';
}
query.oninput=role.onchange=filter;filter();
</script></html>`;
await writeFile(join(dir, 'workspace-report.html'), html);
