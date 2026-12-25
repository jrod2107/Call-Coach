// Shared by the state tests: a throwaway Postgres built from supabase/migrations, a small stand-in for the Supabase
// web address in front of it (same rules, same roles), and pretend outside services (Housecall Pro, Customer Watch,
// Gmail, the AI reader). Nothing here can reach the live site: any address that is not pretended is refused.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdtempSync, existsSync, chmodSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
export const need = createRequire(join(process.cwd(), 'x.js'));   // npm packages come from the folder you run in
const { Pool, types } = need('pg');
for (const oid of [20, 1700]) types.setTypeParser(oid, Number);
types.setTypeParser(1082, (s) => s);                              // dates stay plain text, as on the live site
export const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '../../..');

// ---------- the database ----------
const PORT = 5000 + (process.pid % 900);
let dir = '', bin = '', admin, made = 0;
const asPg = (cmd, args) => process.getuid?.() === 0 ? execFileSync('su', ['postgres', '-c', [join(bin, cmd), ...args].map((a) => `'${a}'`).join(' ')], { stdio: ['ignore', 'ignore', 'pipe'] })
  : execFileSync(join(bin, cmd), args, { stdio: ['ignore', 'ignore', 'pipe'] });
const conn = (database) => ({ host: '127.0.0.1', port: PORT, user: 'postgres', database, max: 20 });
// Stop before a named migration to see how things were without it.
export async function startDb({ before = process.env.BEFORE || '' } = {}) {
  bin = process.env.PG_BIN || ['16', '17', '15', '14'].map((v) => `/usr/lib/postgresql/${v}/bin`).find(existsSync) || '';
  if (!bin) throw new Error('Postgres is needed. Set PG_BIN to the folder that holds initdb.');
  dir = mkdtempSync(join(tmpdir(), 'hub-pg-')); chmodSync(dir, 0o777);
  asPg('initdb', ['-D', join(dir, 'd'), '-A', 'trust', '-U', 'postgres']);
  asPg('pg_ctl', ['-D', join(dir, 'd'), '-o', `-p ${PORT} -k ${dir} -c fsync=off`, '-l', join(dir, 'log'), '-w', 'start']);
  admin = new Pool(conn('postgres'));
  await admin.query('create database template_hub');
  const p = new Pool(conn('template_hub'));
  await p.query(readFileSync(join(HERE, 'base.sql'), 'utf8'));
  const md = join(ROOT, 'supabase/migrations');
  for (const f of readdirSync(md).filter((f) => f.endsWith('.sql')).sort()) {
    if (before && f >= before) break;
    try { await p.query(readFileSync(join(md, f), 'utf8').replace(/^create extension if not exists pg_.*$/gm, '')); }
    catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  await p.end();
}
export async function stopDb() {
  await Promise.all(pools.map((p) => p.end())); if (admin) await admin.end();
  if (dir) { asPg('pg_ctl', ['-D', join(dir, 'd'), '-m', 'immediate', 'stop']); try { rmSync(dir, { recursive: true, force: true }); } catch { /* owned by postgres */ } }
}
const pools = [];
export async function freshDb() {
  const name = `t${++made}`;
  await admin.query(`create database ${name} template template_hub`);
  const pool = new Pool(conn(name)); pools.push(pool); pool.on('error', () => {});
  const q = async (sql, args) => (await pool.query(sql, args)).rows;
  const db = { pool, q, one: async (s, a) => (await q(s, a))[0] };
  db.person = async (name, role, extra = {}) => {
    const id = randomUUID();
    await q('insert into auth.users values ($1,$2)', [id, `${name.toLowerCase()}@test.example`]);
    const cols = { id, email: `${name.toLowerCase()}@test.example`, display_name: name, role, ...extra };
    await q(`insert into profiles (${Object.keys(cols)}) values (${Object.keys(cols).map((_, i) => '$' + (i + 1))})`, Object.values(cols));
    return { id, name, jwt: token({ sub: id, role: 'authenticated', aal: 'aal2' }) };
  };
  // Runs SQL as a signed-in person, under the same rules as the live site.
  db.as = async (who, sql, args) => asRole(pool, who.jwt, async (c) => (await c.query(sql, args)).rows);
  return db;
}
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const token = (claims) => `eyJhbGciOiJub25lIn0.${b64({ exp: 4102444800, ...claims })}.x`;
const claimsOf = (jwt) => { try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')); } catch { return {}; } };
async function asRole(pool, jwt, fn) {
  const c = await pool.connect();
  try {
    const role = jwt === 'svc' ? 'service_role' : jwt.startsWith('eyJ') ? 'authenticated' : 'anon';
    await c.query('begin'); await c.query(`set local role ${role}`);
    await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(jwt === 'svc' ? { role } : claimsOf(jwt))]);
    const r = await fn(c); await c.query('commit'); return r;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}

// ---------- the web address in front of it (the parts of PostgREST the Hub uses) ----------
const id = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error('bad name ' + s); return `"${s}"`; };
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
function cond(col, v, args) {
  if (v.startsWith('not.')) return `not (${cond(col, v.slice(4), args)})`;
  const i = v.indexOf('.'), op = v.slice(0, i), x = v.slice(i + 1);
  const c = col.includes('->>') ? `${id(col.split('->>')[0])}->>'${col.split('->>')[1].replace(/\W/g, '')}'` : id(col);
  if (op === 'is') return `${c} is ${{ null: 'null', true: 'true', false: 'false' }[x]}`;
  if (op === 'in') { const list = (x.slice(1, -1).match(/"(?:[^"\\]|\\.)*"|[^,]+/g) || []).map((s) => s.replace(/^"|"$/g, '')); args.push(list); return `${c}::text = any($${args.length}::text[])`; }
  if (op === 'ilike' || op === 'like') { args.push(x.replace(/\*/g, '%')); return `${c} ${op} $${args.length}`; }
  if (op === 'cs' || op === 'ov') { args.push(x); return `${c} ${op === 'cs' ? '@>' : '&&'} $${args.length}`; }
  if (!OPS[op]) throw new Error('unsupported filter ' + v);
  args.push(x); return `${c} ${OPS[op]} $${args.length}`;
}
const split = (s) => { const out = []; let d = 0, cur = ''; for (const ch of s) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && !d) { out.push(cur); cur = ''; } else cur += ch; } if (cur) out.push(cur); return out; };
const group = (s, word, args) => '(' + split(s.slice(1, -1)).map((t) => { const m = t.match(/^(and|or)(\(.*\))$/); if (m) return group(m[2], m[1], args); const i = t.indexOf('.'); return cond(t.slice(0, i), t.slice(i + 1), args); }).join(` ${word} `) + ')';
export async function rest(pool, req) {
  const u = new URL(req.url), jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), prefer = req.headers.get('prefer') || '';
  const name = u.pathname.replace('/rest/v1/', ''), args = [], m = req.method, text = m === 'GET' || m === 'HEAD' ? '' : await req.text();
  const body = text ? JSON.parse(text) : null, one = /vnd\.pgrst\.object/.test(req.headers.get('accept') || '');
  const J = (b, status = 200, h = {}) => new Response(b === null || m === 'HEAD' ? null : JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...h } });
  try {
    let rows = await asRole(pool, jwt, async (c) => {
      if (name.startsWith('rpc/')) {
        const fn = name.slice(4), b = body || {}, keys = Object.keys(b);
        const sig = (await c.query(`select coalesce(proargnames,'{}') n, coalesce(proallargtypes::oid[], proargtypes::oid[])::regtype[]::text[] t, proretset s, prorettype::regtype::text r, typtype k from pg_proc join pg_type t on t.oid=prorettype where proname=$1 and pronamespace='public'::regnamespace`, [fn])).rows[0];
        if (!sig) throw Object.assign(new Error(`no function ${fn}`), { code: 'PGRST202' });
        const call = `public.${id(fn)}(${keys.map((k, i) => { const t = sig.t[sig.n.indexOf(k)]; args.push(b[k] === null ? null : /^json/.test(t) ? JSON.stringify(b[k]) : b[k]); return `${id(k)} => $${i + 1}::${t}`; })})`;
        const isRow = sig.s || sig.k === 'c' || sig.r === 'record';
        const r = (await c.query(isRow ? `select to_jsonb(x) v from ${call} x` : `select to_jsonb(${call}) v`, args)).rows.map((x) => x.v);
        return { rpc: sig.s ? r : r[0] ?? null };
      }
      const where = [];
      for (const [k, v] of u.searchParams) {
        if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue;
        where.push(k === 'or' || k === 'and' ? group(v, k, args) : cond(k, v, args));
      }
      const w = where.length ? ' where ' + where.join(' and ') : '', t = `public.${id(name)}`;
      const sel = split(u.searchParams.get('select') || '*').map((s) => s.trim());
      const cols = (r) => sel.map((s) => { const e = s.match(/^(?:(\w+):)?(\w+)(?:!\w+)?\((.*)\)$/); if (!e) return s === '*' ? `${r}.*` : `${r}.${id(s)}`;
        const fk = { vendors: 'vendor_id', stock_locations: 'location_id', jobs: 'job_id' }[e[2]] || e[2]; return `(select to_jsonb(z) from (select ${e[3] === '*' ? '*' : split(e[3]).map(id)} from public.${id(e[2] === 'location' ? 'stock_locations' : e[2])} where id=${r}.${id(fk)}) z) as ${id(e[1] || e[2])}`; }).join(',');
      if (m === 'GET' || m === 'HEAD') {
        const o = (u.searchParams.get('order') || '').split(',').filter(Boolean).map((s) => { const [c2, ...f] = s.split('.'); return `${id(c2)} ${f.includes('desc') ? 'desc' : 'asc'}${f.includes('nullslast') ? ' nulls last' : f.includes('nullsfirst') ? ' nulls first' : ''}`; });
        const lim = Number(u.searchParams.get('limit') || 1000), off = Number(u.searchParams.get('offset') || 0);
        const r = (await c.query(`select ${cols('t')} from ${t} t${w}${o.length ? ' order by ' + o : ''} limit ${lim} offset ${off}`, args)).rows;
        if (/count=/.test(prefer)) r.count = Number((await c.query(`select count(*)::int n from ${t}${w}`, args)).rows[0].n);
        return r;
      }
      const list = Array.isArray(body) ? body : [body], keys = [...new Set(list.flatMap((r) => Object.keys(r || {})))];
      const ret = `returning ${cols(id(name))}`;
      if (m === 'DELETE') return (await c.query(`delete from ${t}${w} ${ret}`, args)).rows;
      if (m === 'PATCH') { args.push(JSON.stringify(body)); return (await c.query(`update ${t} set ${keys.map((k) => `${id(k)}=(json_populate_record(null::${t},$${args.length})).${id(k)}`)}${w} ${/representation/.test(prefer) ? ret : ''}`, args)).rows; }
      const con = u.searchParams.get('on_conflict') || (/resolution/.test(prefer) ? (await c.query(`select string_agg(a.attname, ',') k from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey) where indisprimary and indrelid=$1::regclass`, [t])).rows[0].k : '');
      const merge = /merge-duplicates/.test(prefer);
      return (await c.query(`insert into ${t} (${keys.map(id)}) select ${keys.map(id)} from json_populate_recordset(null::${t}, $1)${con && /resolution/.test(prefer) ? ` on conflict (${con.split(',').map(id)}) do ${merge ? 'update set ' + keys.map((k) => `${id(k)}=excluded.${id(k)}`) : 'nothing'}` : ''} ${/representation/.test(prefer) ? ret : ''}`, [JSON.stringify(list)])).rows;
    });
    if (rows && 'rpc' in rows) return J(rows.rpc);
    if (one) return rows.length === 1 ? J(rows[0]) : J({ code: 'PGRST116', message: 'not exactly one row', details: `${rows.length} rows` }, 406);
    return m === 'GET' || m === 'HEAD' ? J(rows, 200, { 'content-range': `0-${rows.length}/${rows.count ?? '*'}` }) : /representation/.test(prefer) ? J(rows, m === 'POST' ? 201 : 200) : J(null, m === 'POST' ? 201 : 204);
  } catch (e) { return J({ code: e.code || 'XX', message: e.message }, e.code === '42501' ? 403 : e.code === '23505' ? 409 : 400); }
}

// ---------- the server functions, bundled from their real source ----------
const { buildSync } = need('esbuild');
let n = 0;
const bdir = mkdtempSync(join(tmpdir(), 'hub-fn-'));
export async function loadFunction(slug, env = {}) {
  const all = { SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_ROLE_KEY: 'svc', SUPABASE_ANON_KEY: 'anon', HCP_API_KEY: 'k', ...env };
  const out = buildSync({ entryPoints: [join(ROOT, 'supabase/functions', slug, 'index.ts')], bundle: true, format: 'esm', external: ['jsr:*'], write: false, logLevel: 'silent' }).outputFiles[0].text.replace(/^import "jsr:.*$/gm, '');
  const f = join(bdir, `${slug}-${++n}.mjs`); writeFileSync(f, out);
  let handler; globalThis.Deno = { env: { get: (k) => all[k] }, serve: (h) => { handler = h; } };
  await import(pathToFileURL(f)); return handler;
}
export const call = async (handler, body, headers = {}) => { const r = await handler(new Request('https://fn.test/', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })); return { status: r.status, body: await r.json() }; };
export const bearer = (who) => ({ authorization: `Bearer ${who.jwt}` });
const realFetch = globalThis.fetch;
// services: { 'host': async (Request) => Response }. dbHook can break or watch one database call: return a Response, or nothing.
export function world(db, services = {}, dbHook = null) {
  const handle = async (url, init) => {
    const req = new Request(url, init), u = new URL(req.url);
    if (services[u.host]) return services[u.host](req, u);
    if (u.host !== 'sb.test') throw new TypeError(`refused: ${u.host} is not pretended in this test`);
    if (u.pathname.startsWith('/functions/') || u.pathname.startsWith('/storage/')) return (services[u.pathname] || (async () => Response.json({})))(req, u);
    if (u.pathname === '/auth/v1/user') { const s = claimsOf((req.headers.get('authorization') || '').slice(7)).sub; return s ? Response.json({ id: s, email: 'x@test.example' }) : Response.json({}, { status: 401 }); }
    const broken = dbHook && (await dbHook(req.clone(), u)); if (broken) return broken;
    return rest(db.pool, req);
  };
  globalThis.fetch = handle; return handle;
}
export const unworld = () => { globalThis.fetch = realFetch; };
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the checks ----------
let pass = 0; const failed = [];
export const ok = (name, c, saw) => { if (c) pass++; else { failed.push(name); console.log('FAIL', name, saw === undefined ? '' : '| saw: ' + JSON.stringify(saw).slice(0, 300)); } };
export const refused = async (name, p, re = /./) => { try { const r = await p; ok(name, false, r ?? 'it was allowed'); } catch (e) { ok(name, re.test(e.message), e.message); } };
export const done = (what) => { console.log(failed.length ? `${what}: FAILED ${failed.length} of ${pass + failed.length}` : `${what}: ${pass} of ${pass} pass`); if (failed.length) process.exitCode = 1; };
export async function suite(what, fn) { try { await startDb(); await fn(); } catch (e) { failed.push('error'); console.log('ERROR', e.stack); } finally { unworld(); await stopDb().catch(() => {}); done(what); } }
