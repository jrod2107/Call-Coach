// Proves each rule in rules.mjs can fail: breaks the rule in a copy of the site held in memory and expects a report.
// A rule without a break listed here fails too, so nobody can add a check that never catches anything.
import { RULES } from './rules.mjs'; import { realSite, check } from './static.mjs'; import { readFileSync } from 'node:fs';
const site = realSite(), known = JSON.parse(readFileSync(new URL('./known.json', import.meta.url), 'utf8'));
const with_ = (changes) => ({ files: [...new Set([...site.files, ...Object.keys(changes)])], read: (f) => (f in changes ? changes[f] : site.read(f)) });
const add = (f, more) => ({ [f]: site.read(f) + '\n' + more }), swap = (f, a, b) => { const s = site.read(f); if (!s.includes(a)) throw new Error(`${f} no longer has: ${a}`); return { [f]: s.replace(a, b) }; };
const M = 'supabase/migrations/29990101000000_x.sql', F = 'supabase/functions/new-one/index.ts', key = 'sk-' + 'ant-' + 'api03abcdefgh12345';
const BREAKS = {
  'no-secrets': [add('config.js', `const k="${key}"`), add('ops/tests/README.md', 'x eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6' + '.eyJ' + 'yb2xlIjoic2VydmljZV9yb2xlIn0' + '.abcdefghijklmnopqrstuvwxyz'), { [F]: 'const API_KEY = ' + '"a1b2c3d4e5f6a7b8c9d0";' }],
  'no-private-files': [{ '.claude/settings.json': '{}' }, { 'jobs/prototype.html': '' }, { 'customers.csv': '' }],
  'no-personal-contacts': [add('home/index.html', '<!-- ask pat@' + 'gmail.com -->'), add('home/index.html', '<!-- 512-' + '392-1234 -->')],
  'table-security': [{ [M]: 'create table public.tools (id int);' }, { [M]: 'create table public.tools (id int);\n-- alter table public.tools enable row level security;' }],
  'open-policy': [{ [M]: 'create policy "x" on public.parts for select to authenticated using (true);' }, { [M]: 'create policy "x" on public.parts for insert to authenticated with check (auth.uid() is not null);' }],
  'view-security': [{ [M]: 'create view public.v as select * from public.jobs;' }],
  'function-role': [{ [F]: 'Deno.serve(async(req)=>{const u=await fetch(`${url}/auth/v1/user`);if(u.status!==200)return new Response("",{status:401});return new Response("ok")});' }, { [F]: '// checks profiles? and returns 403\nDeno.serve(()=>new Response("ok"))' }],
  'hcp-writes': [{ [F]: 'const B="https://api.housecallpro.com";await fetch(B+"/jobs");await hcp("/jobs",{method:"POST"})' }, add('supabase/functions/hcp-schedule/index.ts', 'await hcp(`/jobs/1/schedule`, { method: "PUT" })')],
  region: [add('jobs/index.html', '<script>navigator.sendBeacon("x")</script>'), swap('parts/index.html', 'src="../config.js', 'src="../other.js')],
  'menu-in-step': [swap('tobook/index.html', "['csr','admin'].includes", "['csr','admin','tech'].includes"), swap('shell.js', "href:'stock/',roles:['admin','csr','tech','stock']", "href:'stock/',roles:['admin','csr','stock']"), swap('shell.js', "href:'zones/'", "href:'zone-map/'"), swap('shell.js', "'zones','stock']", "'stock']")],
  'shared-frame': [{ 'vans/index.html': '<script src="../auth.js"></script>' }, { 'vans/index.html': '<script src="../shell.js"></script><script src="../auth.js"></script><script>supabase.createClient()</script>' }],
  'dark-view': [add('app.css', '@media (prefers-color-scheme: dark){body{color:#fff}}'), add('index.html', '<style>@media (prefers-color-scheme: dark){p{color:#fff}}</style>')],
  'central-time': [add('home/index.html', "<script>new Date(x).toLocaleTimeString('en-US',{hour:'numeric'})</script>"), add('stock/index.html', "<script>new Date().toLocaleDateString('en-CA')</script>")],
  'visible-label': [add('eod/index.html', '<input id="x9" placeholder="City">'), add('eod/index.html', '<input id="x9" aria-label="City">'), add('eod/index.html', '<label><input id="x9"></label>')],
};
let bad = 0, n = 0; const fail = (m) => { bad++; console.log('FAIL', m); };
for (const p of check(site, known).problems) fail(`${p.rule.id} is already broken in ${p.f}`);
for (const r of RULES) { if (!BREAKS[r.id]) fail(`${r.id} has no example of a break`); for (const [i, b] of (BREAKS[r.id] || []).entries()) { n++; if (!check(with_(b), known).problems.some((p) => p.rule.id === r.id && p.list.length)) fail(`${r.id} missed break ${i + 1}`); } }
// And things that are fine must stay quiet.
const FINE = [{ [M]: 'create table public.tools (id int);\nalter table public.tools enable row level security;\ncreate policy "t" on public.tools for select to authenticated using (public.has_role(\'csr\',\'admin\'));' }, add('eod/index.html', '<label class="fld"><span>City</span><input id="x9" placeholder="Kyle"></label>'), add('home/index.html', "<script>fmt=new Date(x).toLocaleTimeString('en-US',{timeZone:TZ,hour:'numeric'})</script>"), add('app.css', ':root[data-theme="dark"] .x{color:#fff}')];
for (const [i, b] of FINE.entries()) { n++; const p = check(with_(b), known).problems; if (p.length) fail(`good example ${i + 1} was refused: ${p.map((x) => x.rule.id)}`); }
console.log(bad ? `rules: FAILED ${bad}` : `rules: ${n} of ${n} pass`); process.exit(bad ? 1 : 0);
