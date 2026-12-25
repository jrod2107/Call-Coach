// Tries every table and every server function as every kind of account, on a throwaway copy of the database built
// from supabase/migrations, and compares what each may do with access.json. A new table or function fails here until
// someone writes down who may use it:  node ops/checks/access.test.mjs --write  then read the change before saving it.
// In access.json: r = sees rows, a = can add, e = can edit, d = can delete. No letters = shut out.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'; import { join } from 'node:path';
import { suite, freshDb, ok, loadFunction, call, world, unworld, token, ROOT } from '../tests/states/lib.mjs';
const FILE = join(ROOT, 'ops/checks/access.json'), want = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { tables: {}, functions: {} }, got = { tables: {}, functions: {} };
// Older than supabase/migrations, so the throwaway copy only has bare stand-ins for them and cannot vouch for their rules.
const STAND_INS = ['callback_decisions', 'coach_rules', 'desk_asks', 'household_contacts', 'knowledge', 'playbook', 'pricing_models'];
const PEOPLE = [['waiting', 'pending', {}], ['stock', 'stock', {}], ['tech', 'tech', { hcp_employee_id: 'pro_1' }], ['senior tech', 'tech', { senior: true }], ['office', 'csr', {}], ['parts lead', 'csr', { parts_lead: true }], ['manager', 'csr', { manager: true }], ['admin', 'admin', {}]];

await suite('who may do what', async () => {
  const db = await freshDb(), who = { 'signed out': { jwt: '' } };
  for (const [name, role, extra] of PEOPLE) who[name] = await db.person(name.replace(' ', ''), role, extra);
  who['office, no code'] = { ...who.office, jwt: token({ sub: who.office.id, role: 'authenticated', aal: 'aal1' }) };

  // One made-up row in every table. Limits on the values do not matter here, only who gets in, so they come off first.
  const tables = (await db.q(`select c.oid, c.relname t, c.relrowsecurity rls from pg_class c where c.relnamespace='public'::regnamespace and c.relkind in ('r','p') order by 2`)).filter((x) => !STAND_INS.includes(x.t));
  const c = await db.pool.connect();
  try {
    for (const x of await db.q(`select conrelid::regclass::text t, conname n from pg_constraint where contype='c' and connamespace='public'::regnamespace`)) await c.query(`alter table ${x.t} drop constraint "${x.n}"`);
    await c.query('set session_replication_role = replica');
    for (const { oid, t } of tables) {
      const cols = await db.q(`select attname n, format_type(atttypid,null) ty, atthasdef d, attgenerated g, attidentity i from pg_attribute where attrelid=$1 and attnum>0 and not attisdropped and attnotnull`, [oid]);
      const need = cols.filter((k) => !k.g && !k.i && (!k.d || k.ty === 'uuid')), val = (ty) => (/\[\]$/.test(ty) ? "'{}'" : /^(int|bigint|smallint|numeric|double|real)/.test(ty) ? '1' : ty === 'boolean' ? 'true' : ty === 'uuid' ? 'gen_random_uuid()' : /^json/.test(ty) ? "'{}'" : /^(timestamp|date)/.test(ty) ? 'now()' : ty === 'bytea' ? "''" : "'x'");
      if (!(await db.one(`select count(*)::int n from public."${t}"`)).n) await c.query(`insert into public."${t}" ${need.length ? `(${need.map((k) => `"${k.n}"`)}) values (${need.map((k) => val(k.ty))})` : 'default values'}`);
    }
    // The one job is today, with the technician on it, and everything about a job hangs off it.
    await c.query(`update jobs set scheduled_start=now(), tech_hcp_ids='{pro_1}'`);
    for (const { t } of tables) for (const k of await db.q(`select column_name n, data_type ty from information_schema.columns where table_schema='public' and table_name=$1 and column_name='job_id'`, [t])) if (k.ty === 'uuid') await c.query(`update public."${t}" set job_id=(select id from jobs limit 1)`);
    // Rows that belong to a person belong to the plain technician, so "my own" rules show up in the tech column.
    for (const { t } of tables) for (const k of await db.q(`select column_name n from information_schema.columns where table_schema='public' and table_name=$1 and column_name in ('user_id')`, [t])) await c.query(`update public."${t}" set ${k.n}=$1`, [who.tech.id]);
    for (const { t } of tables) await c.query(`alter table public."${t}" disable trigger user`);   // this looks at the access rules alone; the triggers have their own tests
  } finally { await c.query('reset session_replication_role'); c.release(); }

  for (const { t, rls } of tables) {
    ok(`${t}: row level security is on`, rls);
    const row = await db.one(`select to_jsonb(x) j from public."${t}" x limit 1`), pk = (await db.q(`select a.attname n, format_type(a.atttypid,null) ty from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey) where i.indisprimary and i.indrelid=$1::regclass`, [`public."${t}"`]))[0];
    const plain = await db.q(`select attname n from pg_attribute where attrelid=$1::regclass and attnum>0 and not attisdropped and attgenerated='' and attidentity='' and attname<>coalesce($2,'')`, [`public."${t}"`, pk?.n]);
    const line = {};
    for (const [name, p] of Object.entries(who)) {
      const can = async (sql, args) => { const k = await db.pool.connect(); try { await k.query('begin'); await k.query(`set local role ${p.jwt ? 'authenticated' : 'anon'}`); await k.query(`select set_config('request.jwt.claims',$1,true)`, [p.jwt ? Buffer.from(p.jwt.split('.')[1], 'base64url').toString() : '{}']); return (await k.query(sql, args)).rowCount > 0; } catch (e) { return /^23/.test(e.code || ''); } finally { await k.query('rollback'); k.release(); } };
      const col = plain[0]?.n || pk.n, fresh = { ...row.j }; if (pk?.ty === 'uuid') fresh[pk.n] = '00000000-0000-4000-8000-000000000001'; else if (pk?.ty === 'text') fresh[pk.n] = 'new'; else if (/int/.test(pk?.ty || '')) fresh[pk.n] = 99;
      let s = ''; if (await can(`select 1 from public."${t}"`) === true) s += 'r';
      // An add that gets past the rules and is then stopped by a limit on the values (codes 23xxx) still counts as "may add".
      if (await can(`insert into public."${t}" overriding system value select * from jsonb_populate_record(null::public."${t}",$1)`, [JSON.stringify(fresh)])) s += 'a';
      if (await can(`update public."${t}" set "${col}"="${col}"`)) s += 'e'; if (await can(`delete from public."${t}"`)) s += 'd';
      line[name] = s;
    }
    got.tables[t] = line;
  }

  // Server functions: who is let past the door. Nothing outside is reachable, so a call that gets in fails later on.
  for (const slug of readdirSync(join(ROOT, 'supabase/functions'))) {
    const handler = await loadFunction(slug, { ANTHROPIC_API_KEY: 'k', GOOGLE_MAPS_API_KEY: 'k' }), fdb = await freshDb(), line = {}; world(fdb);
    const staff = { 'signed out': null, 'made-up token': { jwt: 'not-a-token' } }; for (const [name, role, extra] of PEOPLE) staff[name] = await fdb.person(name.replace(' ', ''), role, extra);
    staff['office, no code'] = { jwt: token({ sub: staff.office.id, role: 'authenticated', aal: 'aal1' }) };
    const log = console.error; console.error = () => {};
    for (const [name, p] of Object.entries(staff)) { let r; try { r = await call(handler, {}, p ? { authorization: `Bearer ${p.jwt}` } : {}); } catch (e) { r = { status: 500 }; } line[name] = r.status === 401 || r.status === 403 ? 'refused' : 'in'; }
    console.error = log; unworld(); got.functions[slug] = line;
    ok(`${slug}: signed out is refused`, line['signed out'] === 'refused'); ok(`${slug}: a made-up token is refused`, line['made-up token'] === 'refused'); ok(`${slug}: an account with no role yet is refused`, line.waiting === 'refused');
  }
  if (process.argv.includes('--write')) { const show = (o) => '{\n' + Object.entries(o).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n') + '\n }'; writeFileSync(FILE, `{\n "tables": ${show(got.tables)},\n "functions": ${show(got.functions)}\n}\n`); console.log('access.json written. Read what changed before saving it.'); return; }
  for (const kind of ['tables', 'functions']) for (const name of new Set([...Object.keys(got[kind]), ...Object.keys(want[kind])])) {
    if (!want[kind][name]) { ok(`${name} is new: write down who may use it (--write), and check it is what the owner wants`, false, got[kind][name]); continue; }
    if (!got[kind][name]) { ok(`${name} is gone: take it out of access.json`, false); continue; }
    for (const p of Object.keys(got[kind][name])) ok(`${name}, ${p}: expected "${want[kind][name][p]}"`, got[kind][name][p] === want[kind][name][p], got[kind][name][p]);
  }
});
