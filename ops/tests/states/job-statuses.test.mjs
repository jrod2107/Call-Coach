// Job statuses: what job_statuses() says for each situation, and who may read or change what.
import { freshDb, suite, ok, refused, token } from './lib.mjs';

await suite('job statuses', async () => {
  const db = await freshDb();
  const admin = await db.person('Ada', 'admin'), mgr = await db.person('Max', 'csr', { manager: true }), csr = await db.person('Cam', 'csr'),
    tech = await db.person('Tess', 'tech', { hcp_employee_id: 'e1' }), other = await db.person('Otto', 'tech', { hcp_employee_id: 'e2' }), stock = await db.person('Stu', 'stock');
  const noCode = { ...csr, jwt: token({ sub: csr.id, role: 'authenticated', aal: 'aal1' }) };
  let n = 100;
  // day: days from today, at 10 am Central. visits: list of days.
  const at = (day, h = 10) => db.one(`select ((((now() at time zone 'America/Chicago')::date + $1::int) + make_interval(hours => $2)) at time zone 'America/Chicago') t`, [day, h]).then((r) => r.t);
  const job = async (visits, x = {}) => {
    const v = await Promise.all(visits.map((d) => at(d))), num = String(++n);
    const j = await db.one(`insert into jobs (hcp_job_id,job_number,customer_name,work_status,scheduled_start,scheduled_end,tech_hcp_ids,hcp_created_at)
      values ($1,$2,'Sample Customer','scheduled',$3,$4,'{e1}',now()-interval '20 days') returning id`, ['h' + num, num, v[0] || null, v.at(-1) || null]);
    for (let i = 0; i < v.length; i++) await db.q('insert into job_visits (id,job_id,start_at,tech_hcp_ids) values ($1,$2,$3,$4)', [num + '-' + i, j.id, v[i], '{e1}']);
    for (const [k, val] of Object.entries(x)) await db.q(`update jobs set ${k}=$1 where id=$2`, [val, j.id]);
    return j.id;
  };
  const report = async (id, day, outcome, paid = 'not_due', status = 'sent') => {
    const r = await db.one(`insert into eod_reports (user_id,user_name,work_date,status,sent_at) values ($1,'Tess',(now() at time zone 'America/Chicago')::date+$2::int,$3,$4)
      on conflict (user_id,work_date) do update set status=excluded.status returning id`, [tech.id, day, status, await at(day, 17)]);
    return db.one('insert into eod_job_entries (report_id,job_id,outcome,paid) values ($1,$2,$3,$4) returning id,report_id', [r.id, id, outcome, paid]);
  };
  const part = async (id, status, daysAgo = 0, rule = null) => db.q(`insert into parts (hcp_job_id,job_number,part_number,status,created_at,job_rule) select hcp_job_id,job_number,'P1',$2,now()-make_interval(days=>$3),$4 from jobs where id=$1`, [id, status, daysAgo, rule]);
  const st = async (id, who = csr) => (await db.as(who, 'select * from job_statuses($1)', [[id]]))[0];
  const is = async (name, id, status, reason) => { const s = await st(id); ok(name, s && s.status === status && (reason === undefined || s.reason === reason), s && [s.status, s.reason]); return s; };
  const reasons = Object.fromEntries((await db.q('select label,id from job_status_reasons')).map((r) => [{ 'Waiting on the customer': 'customer', Callback: 'callback' }[r.label] || r.label, r.id]));
  const mark = (id, status, key, note = null, who = csr) => db.as(who, `insert into job_status_marks (job_id,status,reason_id,note) values ($1,$2,$3,$4)
    on conflict (job_id) do update set status=excluded.status, reason_id=excluded.reason_id, note=excluded.note`, [id, status, key && reasons[key], note]);
  const confirm = (id, day, answer = 'confirmed', who = csr) => at(day).then((t) => db.as(who, `insert into visit_confirmations (job_id,start_at,answer) values ($1,$2,$3)
    on conflict (job_id,start_at) do update set answer=excluded.answer`, [id, t, answer]));

  // ----- before the first visit
  await is('a job with no visit waits to be scheduled', await job([]), 'waiting', null);
  { const j = await job([]); await part(j, 'ordered'); await is('with an open part the reason is the part', j, 'waiting', 'Waiting for a part');
    await mark(j, 'waiting', 'customer', 'Away until Friday'); const s = await is('the office reason wins', j, 'waiting', 'Waiting on the customer');
    ok('the note and who set it are there for the office', s.note === 'Away until Friday' && s.set_by_name === 'Cam', s);
    ok('days waiting still count from the booking', Date.now() - s.since > 19 * 864e5, s.since);
    await mark(j, 'cleared'); await is('taking it off goes back to what the Hub sees', j, 'waiting', 'Waiting for a part'); }
  await is('a callback for review waits', await job([], { tags: ['Callback review'] }), 'waiting', 'Callback, needs review');
  ok('a possible callback carries its label', (await st(await job([2], { tags: ['Possible callback'] }))).possible_callback === true);

  // ----- scheduled and confirmed
  { const j = await job([2]); await is('a coming visit is scheduled', j, 'scheduled');
    await mark(j, 'reschedule', 'callback'); await is('a booked visit wins over an office mark', j, 'scheduled');
    await confirm(j, 2); const s = await is('confirmed by phone', j, 'confirmed'); ok('and says by whom', s.answer_by === 'Cam', s);
    await db.q('update job_visits set start_at=$2 where job_id=$1', [j, await at(3)]); await is('a moved visit must be confirmed again', j, 'scheduled');
    await confirm(j, 3, 'asked_to_move'); const a = await is('asking to move it does not change the status', j, 'scheduled'); ok('but it shows', a.visit_answer === 'asked_to_move'); }
  { const j = await job([-3, 2]); await confirm(j, -3); await is('confirming the first visit does not confirm the second', j, 'scheduled'); }
  { const j = await job([0], { work_status: 'in progress', started_at: new Date() }); await is('started today', j, 'in_progress'); }

  // ----- after a visit
  { const j = await job([-2]); await is('a past visit with no word', j, 'no_update');
    const e = await report(j, -2, 'needs_part', 'not_due', 'draft'); await is('a report that was not sent does not count', j, 'no_update');
    await db.q(`update eod_reports set status='sent' where id=$1`, [e.report_id]); const s = await is('needs a part', j, 'reschedule', 'Part installation'); ok('from the report', s.source === 'report', s.source);
    await part(j, 'received', 1); const r = await st(j); ok('the part is here', r.parts_ready === true && r.parts_here === 1, r);
    await part(j, 'ordered', 1); ok('one of two is not enough', (await st(j)).parts_ready === false);
    await db.q(`update parts set job_rule='any' where job_number=(select job_number from jobs where id=$1)`, [j]); ok('unless any part will do', (await st(j)).parts_ready === true);
    await db.q(`insert into eod_job_updates (entry_id,report_id,job_id,user_id,outcome,paid,note) values ($1,$2,$3,$4,'fixed','yes','done after all')`, [e.id, e.report_id, j, tech.id]);
    await is('a later update to the report is used', j, 'paid'); }
  { const j = await job([-2]); await report(j, -2, 'return_visit'); await is('return visit', j, 'reschedule', 'Follow-up visit');
    await db.q(`insert into job_visits (id,job_id,start_at) values ($1,$2,$3)`, ['x' + n, j, await at(2)]); await is('booking it moves it to scheduled', j, 'scheduled');
    await db.q('update job_visits set start_at=$2 where id=$1', ['x' + n, await at(-1)]); await is('once that visit passes, the old answer no longer counts', j, 'no_update'); }
  { const j = await job([-3]); await report(j, -3, 'no_one_home'); await is('no one home', j, 'reschedule', 'No one was home'); }
  { const j = await job([-4]); await report(j, -4, 'quote_given'); await is('a quote to decide on', j, 'follow_up', 'Deciding on a quote');
    await mark(j, 'lost', null, 'Went with a new one'); await is('lost, by the office', j, 'lost'); }
  { const j = await job([-5]); await report(j, -5, 'needs_part'); await db.q(`update jobs set work_status='complete unrated', completed_at=$2 where id=$1`, [j, await at(-5, 11)]);
    await is('finished in Housecall Pro the same day, but a part is needed', j, 'reschedule', 'Part installation');
    await db.q('update jobs set completed_at=$2 where id=$1', [j, await at(-1)]); await is('finished on a later day counts', j, 'paid'); }
  { const j = await job([-6]); await part(j, 'ordered', 5); const s = await is('no report, but a part was asked for after the visit', j, 'reschedule', 'Part installation'); ok('from the parts', s.source === 'parts'); }
  { const j = await job([-6]); await part(j, 'received', 9); await is('a part asked for before the visit proves nothing', j, 'no_update'); }
  { const j = await job([-7]); await report(j, -7, 'other'); await is('"other" leaves it to the office', j, 'no_update');
    const l = await db.as(csr, 'select * from job_statuses()'); ok('and it is on the office list', l.some((x) => x.job_id === j)); }

  // ----- finished
  { const j = await job([-8], { work_status: 'complete unrated', completed_at: await at(-8, 12), total_cents: 20000, balance_cents: 20000 }); await is('done, money owed', j, 'done_unpaid');
    await db.q('update jobs set balance_cents=0 where id=$1', [j]); await is('paid', j, 'paid');
    await mark(j, 'reschedule', 'callback'); await is('a callback on a finished job', j, 'reschedule', 'Callback');
    await db.q('update jobs set completed_at=now() + interval \'1 second\' where id=$1', [j]); await is('finishing it again closes it', j, 'paid'); }
  await is('cancelled', await job([2], { work_status: 'user canceled' }), 'cancelled');
  { const j = await job([-60]); await db.q('delete from job_visits where job_id=$1', [j]); await is('an old job with no visit rows', j, 'no_update'); }

  // ----- who may do what
  const mine = await job([1], { balance_cents: 500 }), waits = await job([]); await mark(waits, 'waiting', 'customer', 'secret note');
  ok('the technician on the job sees its status', (await st(mine, tech))?.status === 'scheduled');
  ok('without the money', (await st(mine, tech)).balance_cents === null);
  ok('another technician does not', (await st(mine, other)) === undefined);
  ok('stock does not', (await st(mine, stock)) === undefined);
  ok('the office without the code does not', (await st(mine, noCode)) === undefined);
  for (const [who, name] of [[tech, 'technician'], [stock, 'stock'], [noCode, 'office without the code']]) {
    ok(`${name}: the office list is empty`, (await db.as(who, 'select * from job_statuses()')).length === 0);
    ok(`${name}: no marks`, (await db.as(who, 'select * from job_status_marks')).length === 0);
    ok(`${name}: no confirmations`, (await db.as(who, 'select * from visit_confirmations')).length === 0);
    await refused(`${name}: cannot set a status`, mark(mine, 'waiting', 'customer', null, who));
    await refused(`${name}: cannot confirm`, confirm(mine, 1, 'confirmed', who));
  }
  const out = { jwt: 'anon' };
  await refused('signed out: no function', db.as(out, 'select * from job_statuses()'), /denied/);
  for (const t of ['job_status_marks', 'visit_confirmations', 'job_status_reasons']) await refused(`signed out: no ${t}`, db.as(out, `select * from ${t}`), /denied/);
  for (const who of [mgr, admin]) { await mark(mine, 'cleared', null, null, who); ok(`${who.name}: reads the list`, (await db.as(who, 'select * from job_statuses()')).length > 5); }
  for (const t of ['job_status_marks', 'visit_confirmations', 'job_status_reasons']) await refused(`even an admin cannot delete from ${t}`, db.as(admin, `delete from ${t}`), /denied/);
  await refused('nobody can sign for someone else', db.as(csr, `update job_status_marks set set_by_name='Max'`), /denied/);
  await refused('nobody can claim the customer texted', db.as(csr, `update visit_confirmations set source='text'`), /denied/);
  await refused('scheduled cannot be set by hand', mark(waits, 'scheduled', null));
  await refused('a reason must fit the status', mark(waits, 'reschedule', 'customer'));
  await refused('a waiting job needs a reason', mark(waits, 'waiting', null));
  await refused('lost needs a note', mark(waits, 'lost', null, ' '));

  // ----- the reasons list
  const add = (who, label) => db.as(who, `insert into job_status_reasons (status,label) values ('waiting',$1) returning id`, [label]);
  await refused('office cannot add a reason', add(csr, 'Weather')); await refused('a technician cannot', add(tech, 'Weather'));
  const [w] = await add(mgr, 'Weather'); ok('a manager can', !!w.id); await refused('not twice', add(mgr, ' weather '), /duplicate/);
  ok('office cannot rename one', (await db.as(csr, `update job_status_reasons set label='X9' returning id`)).length === 0);
  ok('a manager can turn it off', (await db.as(mgr, 'update job_status_reasons set active=false where id=$1 returning updated_by_name', [w.id]))[0].updated_by_name === 'Max');
  await refused('a reason the Hub uses cannot be turned off', db.as(admin, `update job_status_reasons set active=false where key='part_install'`), /built_in/);
  ok('a technician does not see the list', (await db.as(tech, 'select * from job_status_reasons')).length === 0);
});
