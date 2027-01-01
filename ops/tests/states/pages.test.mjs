// The pages themselves, in a real browser: double presses, a list that is out of date, a lost answer, and typing while
// a save is on its way. Needs playwright and @supabase/supabase-js@2.45.4 as well as pg and esbuild.
import { suite, freshDb, loadFunction, ok, wait } from './lib.mjs';
import { openPage, closeBrowser, session } from './browser.mjs';

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const plus = (n) => { const t = new Date(today() + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
await suite('Pages', async () => {
  // ================= End of day =================
  async function eod({ jobs = 2, ...opt } = {}) {
    const db = await freshDb(), tess = await db.person('Tess', 'tech', { hcp_employee_id: 'pro_t' }), ids = [];
    const add = async (n) => { const start = `${today()}T18:00:00Z`;
      const j = await db.one(`insert into jobs (hcp_job_id,job_number,customer_name,work_status,scheduled_start,scheduled_end,tech_hcp_ids,tech_names) values ($1,$2,'Pat Sample','scheduled',$3,$3,'{pro_t}','{Tess}') returning id`, ['h' + n, String(7000 + n), start]);
      await db.q(`insert into job_visits (id,job_id,start_at,end_at,tech_hcp_ids,tech_names) values ($1,$2,$3,$3,'{pro_t}','{Tess}')`, ['v' + n, j.id, start]); ids.push(j.id); return j.id; };
    for (let i = 1; i <= jobs; i++) await add(i);
    const p = await openPage(db, tess, 'eod/', opt);
    await p.until((n) => typeof S !== 'undefined' && !S.loading && S.jobs.length === n, jobs);
    return { db, tess, ids, add, ...p, ents: () => db.q('select * from eod_job_entries') };
  }
  {
    const t = await eod({ onDb: async (req, u) => { if (req.method === 'POST' && /eod_reports|eod_job_entries/.test(u.pathname)) await wait(150); } });
    await t.js(([a, b]) => Promise.all([saveEntry(a, { outcome: 'fixed' }), saveEntry(b, { outcome: 'declined' })]), t.ids);
    ok('two jobs filled in quickly are both saved', (await t.ents()).length === 2, { n: (await t.ents()).length, toast: await t.toast() });
    await t.close();
  }
  {
    const t = await eod({ jobs: 1, onDb: async (req, u) => { if (req.method === 'POST' && /eod_job_entries/.test(u.pathname)) await wait(200); } });
    await t.js(async (id) => { const a = saveEntry(id, { outcome: 'fixed', note: 'first' }); await new Promise((r) => setTimeout(r, 100)); const b = saveEntry(id, { note: 'first and more' }); await Promise.all([a, b]); }, t.ids[0]);
    ok('typing while the first save is on its way is kept', (await t.ents())[0].note === 'first and more' && (await t.js((id) => S.ent[id].note, t.ids[0])) === 'first and more', await t.ents());
    await t.close();
  }
  {
    const t = await eod({ jobs: 1, functions: { 'eod-send': async () => Response.json({ ok: true }) } });
    await t.db.q(`insert into parts (job_number,part_number,status) values ('7001','A1','ready_for_pickup')`);
    await t.js(() => load()); await t.js((id) => saveEntry(id, { outcome: 'needs_part' }), t.ids[0]);
    ok('a part ready for pickup counts as on the Parts desk', (await t.js(() => partsMissing().length)) === 0);
    await t.close();
  }
  {
    let fail = true;
    const t = await eod({ jobs: 1, functions: { 'eod-send': async () => Response.json({ ok: true }) }, onDb: async (req, u) => fail && req.method === 'POST' && /eod_job_entries/.test(u.pathname) ? Response.json({ message: 'down' }, { status: 500 }) : null });
    await t.db.q(`insert into eod_reports (user_id,work_date,user_name) values ($1,$2,'Tess')`, [t.tess.id, today()]); await t.js(() => load());
    await t.js((id) => saveEntry(id, { outcome: 'fixed', note: 'x' }), t.ids[0]); await t.js(() => send());
    ok('a report with an answer that did not save is not sent', t.calls.length === 0, t.calls); await t.close();
  }
  {
    const t = await eod({ jobs: 1, functions: { 'eod-send': async () => { await wait(200); return Response.json({ ok: true }); } } });
    const rep = (await t.db.one(`insert into eod_reports (user_id,work_date,user_name) values ($1,$2,'Tess') returning id`, [t.tess.id, today()])).id;
    await t.db.q(`insert into eod_job_entries (report_id,job_id,outcome,hcp_note_status) values ($1,$2,'fixed','failed')`, [rep, t.ids[0]]);
    await t.db.q(`update eod_reports set status='sent', sent_at=now()`); await t.add(2); await t.js(() => load()); await t.until(() => S.jobs.length === 2);
    await t.js(() => { for (let i = 0; i < 2; i++) { const b = document.querySelector('.sendbar [data-a="send"]'); if (b) b.click(); } }); await wait(500);
    ok('Try again works after another job was added, and a double press sends once', t.calls.length === 1, { calls: t.calls.length, toast: await t.toast() });
    await t.db.q(`update eod_job_entries set hcp_note_status='not_sent'`); await t.js(() => load()); await t.until(() => !S.loading);
    const txt = await t.js(() => document.getElementById('app').innerText);
    ok('a note that never went out is not shown as sent, and can be sent', !/Every note is in Housecall Pro/.test(txt) && /Try again/.test(txt), txt.slice(0, 200));
    await t.close();
  }
  {
    const send = await loadFunction('eod-update'); let n = 0; const notes = [];
    const t = await eod({ jobs: 1, functions: { 'eod-update': async (req) => { const r = await send(req); return ++n === 1 ? Response.json({ error: 'lost' }, { status: 504 }) : r; } },
      services: { 'api.housecallpro.com': async (req) => { if (req.method === 'POST') { notes.push((await req.json()).content); return Response.json({}, { status: 201 }); } return Response.json({ notes: notes.map((content) => ({ content })) }); } } });
    const rep = (await t.db.one(`insert into eod_reports (user_id,work_date,user_name) values ($1,$2,'Tess') returning id`, [t.tess.id, today()])).id;
    await t.db.q(`insert into eod_job_entries (report_id,job_id,outcome,hcp_note_status) values ($1,$2,'needs_part','sent')`, [rep, t.ids[0]]);
    await t.db.q(`update eod_reports set status='sent', sent_at=now()`); await t.js(() => load()); await t.until(() => !S.loading && S.rep);
    await t.page.click('[data-a="updopen"]'); await t.page.click('[data-a="updpick"][data-v="fixed"]'); await t.page.fill('[data-u="note"]', 'Came back and fixed it');
    await t.page.click('[data-a="updsend"]'); await t.until(() => /Not sent/.test(document.getElementById('toast').textContent));
    await t.page.click('[data-a="updsend"]').catch(() => {}); await wait(600);
    ok('an update sent again after a lost answer is one update and one note', (await t.db.q('select id from eod_job_updates')).length === 1 && notes.length === 1, { u: (await t.db.q('select id from eod_job_updates')).length, notes });
    await t.close();
  }

  // ================= Work orders =================
  async function orders(row, opt) {
    const db = await freshDb(), cora = await db.person('Cora', 'csr');
    const w = await db.one(`insert into work_orders (${['source_name', 'contact_name', ...Object.keys(row)]}) values ('Sample PM','Pat Sample'${Object.keys(row).map((_, i) => `,$${i + 1}`).join('')}) returning id`, Object.values(row));
    const p = await openPage(db, cora, 'workorders/', opt); await p.until(() => typeof S !== 'undefined' && !S.loading && S.rows.length === 1);
    await p.js((id) => A.open({ id }), w.id);
    return { db, id: w.id, ...p, now: () => db.one('select * from work_orders where id=$1', [w.id]) };
  }
  {
    const t = await orders({ status: 'new' }); await t.db.q(`update work_orders set approval='approved', approval_amount=250, status='contacting'`);
    await t.js(async (id) => { S.edit.notes = 'Gate code asked'; await A.save({ id }); }, t.id); const w = await t.now();
    ok('saving one field does not undo what someone else changed', w.approval === 'approved' && w.approval_amount === 250 && w.notes === 'Gate code asked', w); await t.close();
  }
  {
    const t = await orders({ status: 'new' }); await t.db.q(`update work_orders set status='cancelled'`);
    await t.js((id) => A.log({ id, k: 'call' }), t.id); ok('logging a call does not reopen an order someone just cancelled', (await t.now()).status === 'cancelled', await t.now()); await t.close();
  }
  {
    const t = await orders({ status: 'draft' }); await t.js((id) => A.cancel({ id }, { dataset: { armed: '1' } }), t.id);
    await t.js((id) => A.reopen({ id }), t.id); const w = await t.now();
    ok('reopening a draft that was cancelled puts it back under review', w.status === 'draft', [w.status, await t.toast()]); await t.close();
  }
  {
    const t = await orders({ status: 'contacting' }); await t.db.q(`update work_orders set status='cancelled'`);
    const said = await t.js(async (id) => { document.getElementById('dlg').insertAdjacentHTML('beforeend', ''); const s = document.getElementById('wostat'); s.value = 'new'; await A.setstat({ id }, { dataset: {} }); return document.getElementById('toast').textContent; }, t.id);
    ok('a status set from an old screen is refused in plain words', (await t.now()).status === 'cancelled' && /Someone else/.test(said), [(await t.now()).status, said]); await t.close();
  }
  const addr = { contact_phone: '5125550100', street: '1 Test St', city: 'Kyle', zip: '78640' };
  const hcpFn = (over = {}) => { const log = []; return { log, fn: async (req) => { const { action, payload } = await req.json(); log.push(action); if (over[action]) { const r = await over[action](log.filter((x) => x === action).length, payload); if (r) return r; }
    return Response.json({ customer_search: { customers: [] }, customer_create: { id: 'cus_1', addresses: [{ id: 'adr_1' }] }, job_create: { id: 'job_1', invoice_number: '9001' } }[action] || { ok: true }); } }; };
  {
    const h = hcpFn(), t = await orders({ status: 'new', ...addr }, { functions: { hcp: h.fn } });
    await t.js((id) => A.phprev({ id }), t.id); await t.db.q(`update work_orders set job_make_started_at=now()`); await t.js((id) => A.phmake({ id }), t.id);
    ok('two people adding the same work order to Housecall Pro: the second is stopped', !h.log.includes('customer_create') && !h.log.includes('job_create'), h.log); await t.close();
  }
  {
    const h = hcpFn({ job_create: (n) => n === 1 ? Response.json({ error: 'HCP returned 422' }, { status: 422 }) : null }), t = await orders({ status: 'new', ...addr }, { functions: { hcp: h.fn } });
    await t.js((id) => A.phprev({ id }), t.id); await t.js((id) => A.phmake({ id }), t.id); await t.js((id) => A.phmake({ id }), t.id); const w = await t.now();
    ok('after a refused job the retry does not make a second customer', h.log.filter((x) => x === 'customer_create').length === 1 && w.hcp_job_number === '9001' && w.job_make_started_at === null, [h.log, w.hcp_job_number, w.job_make_started_at]); await t.close();
  }
  {
    const h = hcpFn({ job_create: (n) => n === 1 ? Response.json({ error: 'no answer' }, { status: 502 }) : null }), t = await orders({ status: 'new', ...addr }, { functions: { hcp: h.fn } });
    await t.js((id) => A.phprev({ id }), t.id); await t.js((id) => A.phmake({ id }), t.id); await t.js((id) => A.phmake({ id }), t.id);
    ok('after a lost answer a plain second press does not make another job', h.log.filter((x) => x === 'job_create').length === 1, h.log);
    const b = await t.js(() => { const x = document.querySelector('[data-a="phmake"][data-force]'); if (x) x.click(); return !!x; }); await wait(500);
    ok('and there is a button to go on after checking', b && (await t.now()).hcp_job_number === '9001', [b, h.log]); await t.close();
  }
  {
    const t = await orders({ status: 'new' }, { functions: { 'work-order-collect': async () => Response.json({ configured: true, busy: true }) } }); await t.js(() => A.checkmail());
    const m = await t.js(() => S.mail.msg); ok('a mail check that is already running says so', /being checked right now/.test(m), m); await t.close();
  }

  // ================= Parts desk =================
  async function parts(row, opt) {
    const db = await freshDb(), cora = await db.person('Cora', 'csr');
    const cols = { job_number: '7001', part_number: 'A1', ...row }, r = await db.one(`insert into parts (${Object.keys(cols)}) values (${Object.keys(cols).map((_, i) => `$${i + 1}`)}) returning id`, Object.values(cols));
    const p = await openPage(db, cora, 'parts/', opt); await p.until(() => typeof S !== 'undefined' && !S.loading && S.parts.length === 1); await p.js((id) => openPart(id), r.id);
    return { db, id: r.id, ...p, now: () => db.one('select * from parts where id=$1', [r.id]) };
  }
  {
    const t = await parts({ status: 'ordered', ordered_on: '2026-12-01' }); await t.db.q(`update parts set status='received', received_on='2026-12-20'`);
    await t.js((id) => A.backorder({ id }), t.id); const p = await t.now();
    ok('a button on an old list cannot undo a part that just arrived', p.status === 'received' && /Someone else/.test(await t.toast()), [p.status, await t.toast()]); await t.close();
  }
  {
    const t = await parts({ status: 'ordered', ordered_on: '2026-12-01' }); await t.db.q(`update parts set status='shipped', tracking_number='1Z', cost=42.5`);
    await t.js(async (id) => { document.getElementById('pf-notes').value = 'Call first'; await A.save({ id }); }, t.id); const p = await t.now();
    ok('saving a note does not wipe the tracking and cost someone else added', p.tracking_number === '1Z' && p.cost === 42.5 && p.notes === 'Call first' && p.status === 'shipped', p); await t.close();
  }
  const move = (t, to) => t.js(async ([id, v]) => { const s = document.getElementById('pf-status'); if (![...s.options].some((o) => o.value === v)) s.add(new Option(v, v)); s.value = v; await A.setstatus({ id }); }, [t.id, to]);
  {
    const t = await parts({ status: 'received', ordered_on: '2026-12-01', received_on: '2026-12-10', return_by: '2027-01-10' }); await move(t, 'ordered'); const p = await t.now();
    ok('a part moved back to ordered is no longer marked as here', p.status === 'ordered' && !p.received_on && !p.return_by && p.ordered_on === '2026-12-01', p); await t.close();
  }
  {
    const t = await parts({ status: 'need_to_order' }); await move(t, 'ready_for_pickup'); const p = await t.now();
    ok('a part set to ready for pickup gets its order date', p.status === 'ready_for_pickup' && p.ordered_on === today(), p); await t.close();
  }

  // ================= Stock =================
  {
    const db = await freshDb(), cora = await db.person('Cora', 'csr'); const loc = (await db.one(`insert into stock_locations (name,kind) values ('Shop T','shop') returning id`)).id;
    await db.q(`insert into stock_catalog (part_number) values ('A1')`); const u = (await db.one(`insert into stock_items (part_number,location_id,purpose) values ('A1',$1,'keep') returning id`, [loc])).id;
    const p = await openPage(db, cora, 'stock/'); await p.until(() => typeof S !== 'undefined' && !S.loading && S.items.length === 1);
    await db.q(`update stock_items set status='held', held_job='9999'`);
    await p.js(async (id) => { const i = document.createElement('input'); i.id = 'u-job'; i.value = '7001'; document.body.append(i); S.dlg = S.dlg || {}; await A.use({ id }).catch(() => {}); }, u);
    const i = await db.one('select status, held_job, used_job from stock_items'); ok('a part just held for another job cannot be used from an old screen', i.status === 'held' && i.held_job === '9999', i); await p.close();
  }

  // ================= To book =================
  async function tobook(prep) {
    const db = await freshDb(), cora = await db.person('Cora', 'csr'); await prep(db, cora);
    const p = await openPage(db, cora, 'tobook/'); await p.until(() => typeof S !== 'undefined' && S.loaded && !S.loading && !/Loading…/.test(document.querySelector('#parts').innerText));
    const waiting = await p.js(() => document.querySelector('#parts').innerText + document.querySelector('#followup').innerText); const errs = p.errors; await p.close(); return { waiting, errs };
  }
  const part = (db, on) => db.q(`insert into parts (job_number,customer_name,part_number,status,received_on) values ('7001','Pat Sample','A1','received',$1)`, [on]);
  {
    const r = await tobook(async (db) => { await part(db, plus(-6)); await part(db, plus(-1)); await db.q(`insert into jobs (hcp_job_id,job_number,work_status,scheduled_start,scheduled_end) values ('h1','7001','scheduled',$1,$1)`, [plus(-3) + 'T18:00:00Z']); });
    ok('a part that came in after the last visit still needs a visit', /Pat Sample/.test(r.waiting), r);
  }
  {
    const r = await tobook(async (db, who) => { await part(db, plus(-6)); await part(db, plus(-1)); await db.q(`insert into booking_marks (kind,item_key,state) values ('job','7001','scheduled')`); await db.q(`alter table booking_marks disable trigger user`); await db.q(`update booking_marks set set_at=$1`, [plus(-3) + 'T18:00:00Z']); });
    ok('"Already scheduled" from before the newest part does not hide the job', /Pat Sample/.test(r.waiting), r);
  }
  {
    const r = await tobook(async (db) => { await part(db, plus(-6)); await part(db, plus(-1)); await db.q(`insert into jobs (hcp_job_id,job_number,work_status,scheduled_start,scheduled_end) values ('h1','7001','scheduled',$1,$1)`, [plus(3) + 'T18:00:00Z']); });
    ok('a job with a visit after its newest part leaves the list', !/Pat Sample/.test(r.waiting), r);
  }

  // ================= Sign-in screen for kept-back pages =================
  for (const code of [false, true]) {
    const db = await freshDb(), cora = await db.person('Cora', 'csr'); let down = true;
    const auth = async (req, u) => { if (/token/.test(u.pathname)) return Response.json(session(cora)); if (/challenge$/.test(u.pathname)) return Response.json({ id: 'c1', type: 'totp', expires_at: 4102444800 }); if (/verify$/.test(u.pathname)) return Response.json(session(cora)); return Response.json(session(cora).user); };
    const low = { ...cora, jwt: cora.jwt.split('.').map((x, i) => i === 1 ? Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(x, 'base64url')), aal: 'aal1' })).toString('base64url') : x).join('.') };
    const p = await openPage(db, code ? low : cora, 'intake/', { auth, signedIn: code, onDb: async (req, u) => /protected_pages/.test(u.pathname) ? (down ? Response.json({ message: 'down' }, { status: 500 }) : Response.json({ html: '<p id="opened">Opened</p>', sha256: 'x' })) : null });
    if (code) { await p.page.fill('#gate-code', '123456'); await p.page.click('#gate button[type=submit]'); }
    else { await p.page.fill('#gate-email', 'x@test.example'); await p.page.fill('#gate-pass', 'pw'); await p.page.click('#gate button[type=submit]'); }
    const told = await p.until(() => /Could not load/.test((document.querySelector('#gate') || {}).innerText || '')); down = false;
    await p.js(() => { const x = [...document.querySelectorAll('#gate button')].find((y) => /try again|sign in|continue/i.test(y.textContent)); if (x) x.click(); });
    ok(`a page that did not load can be opened with a second press (${code ? 'after the code' : 'after the password'})`, told && await p.until(() => !!document.querySelector('#opened')), { told, gate: await p.js(() => (document.querySelector('#gate') || {}).innerText) }); await p.close();
  }

  // ================= Staff overseas =================
  {
    const db = await freshDb(), cora = await db.person('Cora', 'csr');
    for (const where of ['home', 'parts', 'stock', 'tobook', 'workorders']) {
      const p = await openPage(db, cora, where + '/', { timezoneId: 'Asia/Manila', now: '2026-12-25T18:00:00Z' });
      const d = await p.js(() => today()); ok(`${where}: noon on Dec 25 in Texas is Dec 25 for staff in Manila`, d === '2026-12-25', d); await p.close();
    }
  }

  // ================= Settings: is the mail it watches still the mail we use? =================
  {
    const db = await freshDb(), ada = await db.person('Ada', 'admin');
    const last = (x) => db.q(`insert into collector_config (key,value) values ('mailboxes','old@own.test'),('last_run',$1) on conflict (key) do update set value=excluded.value`, [JSON.stringify({ at: new Date().toISOString(), ok: true, problems: [], ...x })]);
    const show = async () => { const p = await openPage(db, ada, 'settings/'); await p.until(() => /Inboxes it watches/.test(document.getElementById('app').textContent)); const t = await p.js(() => document.getElementById('app').textContent), e = p.errors; await p.close(); return e.length ? 'ERROR ' + e : t; };
    await last({}); let t = await show();
    ok('a week without one work order email is a warning', /No email from these senders in 7 days/.test(t) && /old@own\.test/.test(t) && /old Microsoft mail/.test(t), t.slice(-600));
    await last({ source: 'google', watched: ['hub@own.test'] }); await db.q(`insert into work_order_mail (message_id,mailbox,outcome) values ('<1@x>','hub@own.test','ignored')`); t = await show();
    ok('on Google it names the Google inbox, and no warning when mail is coming', /hub@own\.test/.test(t) && !/old@own\.test/.test(t) && /Google mail, read only/.test(t) && !/No email from these senders/.test(t), t.slice(-600));
  }
  await closeBrowser();
});
await closeBrowser();
