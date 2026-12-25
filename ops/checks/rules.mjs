// The project rules that a computer can check by reading the files. Each rule has the sentence people need when it
// fails (say), and find(site), which lists every place the rule is broken. `node ops/checks/static.mjs` runs them.
// site.files: every file's path. site.read(path): its text. Nothing here needs the internet or an install.
const pages = (site) => site.files.filter((f) => /\.html$/.test(f)), web = (site) => site.files.filter((f) => /\.(html|js|css)$/.test(f) && !f.startsWith('ops/'));
const sql = (site) => site.files.filter((f) => /^supabase\/migrations\/.*\.sql$/.test(f)), fns = (site) => site.files.filter((f) => /^supabase\/functions\/[^/]+\/index\.ts$/.test(f));
const text = (f) => /\.(html|js|mjs|cjs|css|ts|sql|md|sh|json|plist|yml|webmanifest)$/.test(f) && f !== 'package-lock.json';
const each = (s, re, fn) => { for (const m of s.matchAll(re)) fn(m, s.slice(0, m.index).split('\n').length); };
const noComments = (s) => s.replace(/--.*$/gm, (c) => ' '.repeat(c.length)).replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
const lineOf = (s, i) => s.slice(s.lastIndexOf('\n', i) + 1, (s.indexOf('\n', i) + 1 || s.length + 1) - 1);
const roles = (s) => [...s.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort().join(' ');
const scan = (list, re, why) => (site) => list(site).flatMap((f) => { const out = []; each(site.read(f), re, (m, line) => out.push({ f, line, why: typeof why === 'function' ? why(m) : why, m })); return out; });

export function menuOf(shell) {
  const nav = [...shell.matchAll(/\{k:'(\w+)',label:'([^']+)',href:'([^']+)',roles:\[([^\]]*)\]/g)].map((m) => ({ k: m[1], label: m[2], href: m[3], roles: roles(m[4]) }));
  return { nav: nav.filter((n) => n.k !== 'settings'), settings: nav.find((n) => n.k === 'settings'), tech: ((shell.match(/TECH_ORDER=\[([^\]]*)\]/) || [])[1] || '').match(/\w+/g) || [] };
}

export const RULES = [
  { id: 'no-secrets', say: 'The repository is public. Keys, tokens and passwords never go in a file: the owner enters them in the Supabase dashboard.',
    find: (site) => site.files.filter(text).flatMap((f) => { const out = [];
      each(site.read(f), /sk-ant-[\w-]{8,}|sb_secret_\w+|AIza[\w-]{30,}|GOCSPX-[\w-]+|gh[pousr]_\w{30,}|github_pat_\w+|sk_live_\w+|xox[bp]-[\w-]+|AKIA[A-Z0-9]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[\w-]{20,}\.eyJ[\w-]{20,}\.[\w-]{20,}/g, (m, line) => out.push({ f, line, why: 'looks like a key: ' + m[0].slice(0, 7) + '...' }));
      // anything named like a secret that is given a long literal value
      each(site.read(f), /\b[\w-]*(?:secret|password|passwd|api_?key|private_?key|token)["']?\s*[:=]\s*["']([\w+/=.-]{16,})["']/gi, (m, line) => { if (/\d/.test(m[1]) && /[a-z]/i.test(m[1]) && !m[1].startsWith('sb_publishable_')) out.push({ f, line, why: 'a value is filled in for ' + m[0].split(/["'\s:=]/)[0] }); });
      return out; }) },
  { id: 'no-private-files', say: 'The .claude folder, prototype pages, exports and spreadsheets are never committed.',
    find: (site) => site.files.filter((f) => /(^|\/)(\.claude|node_modules)\/|(^|\/)\.env|prototype|(^|\/)exports?[/.]|\.(csv|xlsx?|tsv|dump|bak)$/i.test(f)).map((f) => ({ f, line: 1, why: 'this kind of file must not be committed' })) },
  { id: 'no-personal-contacts', say: 'The repository is public: no customer or staff contact details. Use example.com addresses and 555-01xx phone numbers in examples.',
    find: (site) => site.files.filter(text).flatMap((f) => { const out = [];
      each(site.read(f), /[\w.+-]+@([\w-]+\.)+[a-z]{2,}/gi, (m, line) => { if (!/@(.*\.)?(example(\.com|\.org|\.invalid)?|test\.example|example\.invalid|rentvine\.com|managebuilding\.com|equips\.com|gserviceaccount\.com|anthropic\.com)$|^(service|hub|office|info)@|^supabase-js@|^git@/i.test(m[0]) && !/@\d/.test(m[0])) out.push({ f, line, why: 'email address ' + m[0].replace(/^(.).*@/, '$1...@') }); });
      each(site.read(f), /(?<![\d.-])(?:\(\d{3}\) ?|\d{3}[-.])(\d{3})[-.](\d{4})(?![\d.-])/g, (m, line) => { if (!(m[1] === '555' && m[2].startsWith('01'))) out.push({ f, line, why: 'a phone number' }); });
      return out; }) },
  { id: 'table-security', say: 'Every new table gets "enable row level security" and its policies in the same migration.',
    find: (site) => sql(site).flatMap((f) => { const out = [], s = noComments(site.read(f));
      each(s, /create table\s+(?:if not exists\s+)?(?:(\w+)\.)?(\w+)/gi, (m, line) => { if (!new RegExp(`alter table\\s+(?:only\\s+)?(?:${m[1] || 'public'}\\.)?${m[2]}\\s+enable row level security`, 'i').test(s)) out.push({ f, line, why: `table ${m[2]} has no row level security` }); });
      return out; }) },
  { id: 'open-policy', say: 'A rule must name who gets in (has_role, is_manager, is_admin, can_see_job...). "true" lets in every account, even one with no role yet.',
    find: (site) => sql(site).flatMap((f) => { const out = []; each(noComments(site.read(f)), /\b(using|with check)\s*\(\s*(true|auth\.uid\(\) is not null|auth\.role\(\)\s*=\s*'authenticated')\s*\)/gi, (m, line) => out.push({ f, line, why: m[0] })); return out; }) },
  { id: 'view-security', say: 'A view must be created "with (security_invoker = true)", or it skips the rules of the tables under it.',
    find: (site) => sql(site).flatMap((f) => { const out = []; each(noComments(site.read(f)), /create\s+(?:or replace\s+)?view\s+([\w.]+)([\s\S]{0,80}?)\bas\b/gi, (m, line) => { if (!/security_invoker\s*=\s*(true|on)/i.test(m[2])) out.push({ f, line, why: `view ${m[1]}` }); }); return out; }) },
  { id: 'function-role', say: 'Every server function checks the caller\'s role itself. Signed in is not enough. ops/checks/access.test.mjs tries each one as every role.',
    find: (site) => fns(site).filter((f) => { const s = noComments(site.read(f)).replace(/^\s*\/\/.*$/gm, ''); return !(/\/rest\/v1\/profiles\?|["'`]profiles\?|from\(["']profiles["']\)|rpc\/(is_\w+|has_role)|rpc\(["'](is_\w+|has_role)/.test(s) && /\b40[13]\b/.test(s)); }).map((f) => ({ f, line: 1, why: 'no role check found' })) },
  { id: 'hcp-writes', say: 'Housecall Pro is the source of truth. Only hcp (call intake), eod-send and eod-update (job notes) may change anything in it. A new one needs the owner\'s yes, then a line here.',
    find: (site) => site.files.filter((f) => /^supabase\/functions\/.*\.ts$/.test(f) && !/^supabase\/functions\/(hcp|eod-send|eod-update)\//.test(f)).flatMap((f) => { const s = site.read(f), out = [];
      if (/api\.housecallpro\.com/.test(s)) each(s, /(\bhcp\w*\([^;]{0,200}?|housecallpro\.com[^;]{0,300}?)method:\s*["'](POST|PUT|PATCH|DELETE)["']/g, (m, line) => out.push({ f, line, why: `sends a ${m[2]} to Housecall Pro` })); return out; }) },
  { id: 'region', say: 'Pages call server functions with fetch or functions.invoke after loading config.js, which runs them next to the database.',
    find: (site) => web(site).flatMap((f) => { const s = site.read(f), out = []; each(s, /XMLHttpRequest|sendBeacon/g, (m, line) => out.push({ f, line, why: m[0] + ' skips the region setting' }));
      if (/\.html$/.test(f) && /functions\/v1|functions\.invoke/.test(s) && !/src="[./]*config\.js/.test(s)) out.push({ f, line: 1, why: 'config.js is not loaded' }); return out; }) },
  { id: 'menu-in-step', say: 'A page in the menu (NAV in shell.js) must exist, load shell.js and the sign-in, and let in the same roles as the menu shows it to.',
    find: (site) => { const out = [], m = menuOf(site.read('shell.js'));
      for (const n of [...m.nav, m.settings].filter(Boolean)) { const f = n.href + 'index.html', s = site.read(f), at = (why) => out.push({ f: s ? f : 'shell.js', line: 1, why });
        if (!s) { at(`the menu links to ${n.href} but there is no page`); continue; }
        if (!new RegExp(`shell\\.js"[^>]*data-page="${n.k}"`).test(s)) at(`does not load shell.js with data-page="${n.k}"`);
        if (/src="[./]*gate\.js"/.test(s)) continue;               // kept in the database, which decides who may read it
        if (!/src="[./]*auth\.js"/.test(s)) at('does not load auth.js');
        const own = s.match(/const (?:allowed|office)\s*=\s*\(\)\s*=>\s*!!S\.me\s*&&\s*\[([^\]]*)\]\.includes\(S\.me\.role\)/g) || [], got = own.map((o) => roles(o));
        if (!got.length) at('has no allowed() role check'); else if (!got.includes(n.roles)) at(`lets in [${got[0]}] but the menu shows it to [${n.roles}]`); }
      for (const n of m.nav) if (/\btech\b/.test(n.roles) !== m.tech.includes(n.k)) out.push({ f: 'shell.js', line: 1, why: `${n.k} is out of step with TECH_ORDER` });
      return out; } },
  { id: 'shared-frame', say: 'Every page loads the shared menu (shell.js) and signs in through auth.js or gate.js, not its own copy.',
    find: (site) => pages(site).filter((f) => !['intake/beta.html', 'printer-test/index.html'].includes(f)).flatMap((f) => { const s = site.read(f), out = [];
      if (!/src="[./]*shell\.js"/.test(s)) out.push({ f, line: 1, why: 'shell.js is not loaded' }); if (!/src="[./]*(auth|gate)\.js"/.test(s)) out.push({ f, line: 1, why: 'no shared sign-in' });
      each(s, /signInWithPassword|createClient\(/g, (m, line) => out.push({ f, line, why: 'its own copy of sign-in: ' + m[0] })); return out; }) },
  { id: 'dark-view', say: 'Dark colours go under [data-theme="dark"]. Light or dark is each person\'s choice, and a prefers-color-scheme rule ignores it.',
    find: scan(web, /@media[^{]*prefers-color-scheme/g, 'dark colours that ignore the person\'s choice') },
  { id: 'central-time', say: 'Dates and times are shown in Central time: pass timeZone:\'America/Chicago\' (or TZ). Staff work from other time zones.',
    find: (site) => web(site).flatMap((f) => { const out = [];
      each(site.read(f), /(new Date\(([^()]|\([^()]*\))*\)|\w+)\.toLocale(?:Date|Time)?String\(((?:[^()]|\([^()]*\))*)\)/g, (m, line) => {
        const dated = /toLocale(Date|Time)String/.test(m[0]) || /month:|hour:|weekday:|day:/.test(m[3]);
        if (dated && !/timeZone/.test(m[3]) && !/T12:00:00/.test(/^\w+$/.test(m[1]) ? lineOf(site.read(f), m.index) : m[1])) out.push({ f, line, why: 'uses the clock of the device: ' + m[0].slice(0, 60) }); });
      return out; }) },
  { id: 'visible-label', say: 'Every field has a visible label above it. A placeholder or aria-label alone is not enough.',
    find: (site) => web(site).flatMap((f) => { const s = site.read(f), out = [];
      each(s, /<(input|select|textarea)\b(?:[^>"'`]|"[^"]*"|'[^']*'|`[^`]*`)*>/g, (m, line) => {
        if (/type="(hidden|checkbox|radio|file|submit|button)"/.test(m[0])) return;
        const before = s.slice(0, m.index), open = before.lastIndexOf('<label'), inLabel = open > before.lastIndexOf('</label>') && /[A-Za-z]{2}/.test(before.slice(open).replace(/<[^>]*>/g, ''));
        if (before.lastIndexOf('<td') > before.lastIndexOf('</td>') && /aria-label=/.test(m[0])) return;   // a table cell: the column heading is the label
        const id = (m[0].match(/\bid="([\w-]+)"/) || [])[1];
        if (!inLabel && !(id && s.includes(`for="${id}"`)) && !/aria-labelledby=/.test(m[0])) out.push({ f, line, why: 'no visible label: ' + m[0].slice(0, 70) }); });
      return out; }) },
];
