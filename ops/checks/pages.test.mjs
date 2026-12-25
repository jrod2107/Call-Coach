// Opens every signed-in page in a real browser as each kind of account, on a phone and on a desktop, with made-up
// sign-ins and one made-up job. Nothing leaves this computer. Checks the menu, screen width, button size, dark view and dates.
import { readFileSync, existsSync, writeFileSync } from 'node:fs'; import { join, extname, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright'; import { menuOf } from './rules.mjs';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..'), { nav, tech } = menuOf(readFileSync(join(ROOT, 'shell.js'), 'utf8')), KNOWN = join(ROOT, 'ops/checks/known-buttons.json');
let pass = 0, bad = 0; const ok = (n, c, saw = '') => { if (c) pass++; else { bad++; console.log('FAIL', n, saw && '| ' + JSON.stringify(saw).slice(0, 260)); } };
const TYPE = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/json' };
// Stands in for the Supabase library: signed in, code entered, one job today, every other table empty.
const STUB = (p) => `(()=>{const P=${JSON.stringify(p)},s={access_token:'a.'+btoa(JSON.stringify({aal:'aal2',amr:[]}))+'.c',user:{id:P.id,email:P.email}};
 const now=new Date().toISOString(),job={id:'j1',hcp_job_id:'h1',job_number:'1001',description:'Dryer not heating',work_status:'scheduled',scheduled_start:now,scheduled_end:now,arrival_window:60,tech_hcp_ids:['p1'],tech_names:['Pat'],tags:[],job_type:'Repair',customer_name:'Sample Customer',city:'Kyle',zip:'78640',visit_id:'v1',visit_count:1,visit_number:1,hcp_created_at:now};
 const rows={profiles:[P],jobs:[job],job_visit_list:[job]};
 const q=(t,one)=>new Proxy(function(){},{get:(_,k)=>k==='then'?(f,r)=>Promise.resolve({data:one?(rows[t]||[null])[0]:rows[t]||[],error:null,count:0}).then(f,r):()=>q(t,one||k==='maybeSingle'||k==='single')});
 const auth={getSession:async()=>({data:{session:s}}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),signOut:async()=>({}),stopAutoRefresh(){},mfa:{getAuthenticatorAssuranceLevel:async()=>({data:{currentLevel:'aal2',nextLevel:'aal2'}}),listFactors:async()=>({data:{totp:[{id:'f',status:'verified'}],all:[]}})}};
 const ch={on(){return ch},subscribe(){return ch}};window.supabase={createClient:()=>({auth,from:q,rpc:()=>q('rpc'),functions:{invoke:async()=>({data:null,error:{message:'none'}})},channel:()=>ch,removeChannel(){},storage:{from:()=>({createSignedUrl:async()=>({data:null})})}})}})()`;
const PEOPLE = { tech: { role: 'tech', hcp_employee_id: 'p1' }, office: { role: 'csr' }, stock: { role: 'stock' }, admin: { role: 'admin' } };
const browser = await chromium.launch();
async function open(who, path, { width = 390, theme, device = 'light', now } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: device, timezoneId: 'Asia/Manila' }), page = await ctx.newPage(), p = { id: 'u1', email: 'person@example.com', display_name: 'Pat', manager: false, senior: false, parts_lead: false, ...PEOPLE[who] };
  page.errors = []; page.on('pageerror', (e) => page.errors.push(e.message)); if (now) await page.clock.setFixedTime(new Date(now));
  await page.addInitScript((t) => { if (t) localStorage.setItem('shell:theme', t); }, theme);
  await page.route('**/*', (r) => { const u = new URL(r.request().url()); if (/supabase-js/.test(u.pathname)) return r.fulfill({ contentType: 'text/javascript', body: STUB(p) });
    if (u.host !== 'hub.test') return r.abort(); const f = join(ROOT, u.pathname.endsWith('/') ? u.pathname + 'index.html' : u.pathname); return existsSync(f) ? r.fulfill({ contentType: TYPE[extname(f)] || 'text/plain', body: readFileSync(f) }) : r.fulfill({ status: 404, body: '' }); });
  await page.goto('http://hub.test/' + path); await page.waitForSelector('html.as-on', { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(120); return page;
}
const small = {}, known = existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, 'utf8')) : {}, jobs = [];
for (const who of Object.keys(PEOPLE)) for (const n of nav.filter((x) => x.roles.split(' ').includes(PEOPLE[who].role) && existsSync(join(ROOT, x.href, 'index.html')) && !/gate\.js"/.test(readFileSync(join(ROOT, x.href, 'index.html'), 'utf8')))) jobs.push(async () => {
  const at = `${n.href} as ${who}`, page = await open(who, n.href), r = await page.evaluate(() => { const seen = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden' && b.right > 0; };
    return { on: document.documentElement.classList.contains('as-on'), wide: document.documentElement.scrollWidth - innerWidth, pills: [...document.querySelectorAll('.pill')].filter((e) => !e.textContent.trim()).length,
      menu: [...document.querySelectorAll('.as-nav .as-item')].map((e) => e.getAttribute('href').replace(/^\.\.\/|\/$/g, '')), bar: [...document.querySelectorAll('.as-tabs > *')].map((e) => e.textContent.trim()),
      small: [...document.querySelectorAll('button,a.btn,.as-tabs a')].filter((e) => seen(e) && !e.closest('.as-side') && e.getBoundingClientRect().height < 43.5).map((e) => e.textContent.trim().slice(0, 30) + ' ' + Math.round(e.getBoundingClientRect().height)) }; });
  ok(`${at}: opens without an error`, r.on && !page.errors.length, page.errors); ok(`${at}: no sideways scrolling on a phone`, r.wide <= 0, r.wide); ok(`${at}: every status has a word`, r.pills === 0);
  const expect = nav.filter((x) => x.roles.split(' ').includes(PEOPLE[who].role)).map((x) => x.k); if (who === 'tech') expect.sort((a, b) => tech.indexOf(a) - tech.indexOf(b));
  ok(`${at}: the menu shows this role's pages in the standard order`, r.menu.join() === expect.join(), r.menu); ok(`${at}: at most five on the phone bar`, r.bar.length <= 5, r.bar);
  if (who === 'tech') { ok(`${at}: phone bar is My day`, r.bar.join() === 'Home,Schedule,Parts desk,End of day,More', r.bar); small[n.href] = r.small; }
  await page.context().close();
});
jobs.push(async () => { let seen = 0; for (const n of nav) { if (!existsSync(join(ROOT, n.href, 'index.html')) || !/const today=/.test(readFileSync(join(ROOT, n.href, 'index.html'), 'utf8'))) continue;   // 2 am on Dec 9 in Manila is noon on Dec 8 in Texas
  const page = await open('admin', n.href, { now: '2026-12-08T18:00:00Z' }), d = await page.evaluate("typeof today==='function'?today():''"); if (d) seen++; if (d) ok(`${n.href}: "today" is the Central day for staff overseas`, d === '2026-12-08', d); await page.context().close(); } ok('the date check reached the pages', seen >= 5, seen); });
jobs.push(async () => { for (const [theme, device] of [['light', 'dark'], ['dark', 'light']]) { const page = await open('office', 'tobook/', { theme, device }), r = await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor]); ok(`${theme} view wins over a device set to ${device}`, r[0] === theme && r[1] === (theme === 'dark' ? 'rgb(17, 19, 21)' : 'rgb(243, 244, 246)'), r); await page.context().close(); } });
jobs.push(async () => { const page = await open('tech', 'home/', { width: 1200 }); const fold = () => page.evaluate(() => document.documentElement.classList.contains('as-mini'));
  await page.click('.as-burger'); ok('the menu folds away', await fold()); await page.reload(); await page.waitForSelector('html.as-on'); ok('and stays folded next time', await fold()); ok('each icon says its page name', await page.evaluate(() => [...document.querySelectorAll('.as-nav .as-item')].every((e) => e.title)));
  const keys = await page.evaluate(() => { AppShell.setOrder(['zones', 'intake', 'workorders', 'home']); return AppShell.items().map((i) => i.k); }); ok('a person\'s own order never adds a page', keys[0] === 'zones' && !keys.includes('intake') && !keys.includes('workorders') && keys.length === tech.length, keys); await page.context().close(); });
await Promise.all(Array.from({ length: 4 }, async () => { while (jobs.length) await jobs.shift()(); })); await browser.close();
if (process.argv.includes('--write-known')) { writeFileSync(KNOWN, JSON.stringify(Object.fromEntries(Object.entries(small).filter(([, v]) => v.length).map(([k, v]) => [k, v.length]).sort()), null, 1) + '\n'); console.log(small); }
else for (const [p, list] of Object.entries(small)) { const had = known[p] || 0; ok(`${p}: buttons at least 44 pixels tall for technicians (${had} old ones known)`, list.length <= had, list); ok(`${p}: fewer small buttons now, lower the number in known-buttons.json`, list.length >= had, list.length); }
console.log(bad ? `pages: FAILED ${bad} of ${pass + bad}` : `pages: ${pass} of ${pass} pass`); process.exit(bad ? 1 : 0);
