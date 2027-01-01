// How each visit ended, why we went, and the daily count: what the Hub works out, and who may see or change it.
import { suite, freshDb, ok, refused, token } from './lib.mjs';

await suite('visit results', async () => {
  const db = await freshDb();
  const jake = await db.person('Ada', 'admin', { hcp_employee_id: 'e9', lead_tech: true }), mgr = await db.person('Max', 'csr', { manager: true }), csr = await db.person('Cam', 'csr'),
    ann = await db.person('Ann', 'tech', { hcp_employee_id: 'e1' }), bob = await db.person('Bob', 'tech', { hcp_employee_id: 'e2' }),
    stock = await db.person('Sid', 'stock'), pending = await db.person('Pia', 'pending');
  const noCode = { jwt: token({ sub: csr.id, role: 'authenticated', aal: 'aal1' }) }, anon = { jwt: 'anon' };
  const D = (d) => db.one(`select ((now() at time zone 'America/Chicago')::date + $1::int)::text d`, [d]).then((r) => r.d);
  let n = 9000;
  const job = async (days, x = {}) => {
    const num = x.job_number || String(++n); delete x.job_number;
    const j = await db.one(`insert into jobs (hcp_job_id,job_number,customer_name,customer_hcp_id,description,work_status,tech_hcp_ids,tech_names) values ($1,$2,'Sample','c1','Washer','scheduled','{e1}','{Ann}') returning id`, ['h' + num, num]);
    let i = 0; for (const d of days) await visit(j.id, d, num + '-' + i++);
    for (const [k, v] of Object.entries(x)) await db.q(`update jobs set ${k}=$1 where id=$2`, [v, j.id]);
    return j.id;
  };
  const visit = async (id, d, key) => db.q(`insert into job_visits (id,job_id,start_at,arrival_window,tech_hcp_ids,tech_names) values ($1,$2,(($3::date + interval '1 minute') at time zone 'America/Chicago'),120,'{e1}','{Ann}')`, [key, id, await D(d)]);
  const answer = async (who, id, d, outcome, { status = 'draft', covered = null } = {}) => {
    const r = await db.one(`insert into eod_reports (user_id,user_name,work_date,status) values ($1,$2,$3,$4) on conflict (user_id,work_date) do update set status=excluded.status returning id`, [who.id, who.name, await D(d), status]);
    await db.q('insert into eod_job_entries (report_id,job_id,outcome,covered_by) values ($1,$2,$3,$4) on conflict (report_id,job_id) do update set outcome=excluded.outcome', [r.id, id, outcome, covered]);
  };
  const row = async (id, d, who = csr) => (await db.as(who, 'select * from visit_results($1)', [await D(d)])).find((r) => r.job_id === id);
  const why = async (what, id, d, want, cb = null) => { const r = await row(id, d); ok('why: ' + what, r?.why === want && r.callback === cb, r); };

  // ---- why we went
  const a = await job([-9, -1]); await why('a new job', a, -9, 'first');
  await answer(ann, a, -9, 'needs_part'); await why('back after "needs a part"', a, -1, 'part_install');
  { const j = await job([-9, -2]); await answer(ann, j, -9, 'return_visit'); await why('back to finish', j, -2, 'other_return'); }
  { const j = await job([-9, -2]); await answer(ann, j, -9, 'no_one_home'); await why('nobody was home last time, so still the first', j, -2, 'first'); }
  { const j = await job([-9, -2]); await answer(ann, j, -9, 'fixed'); await why('back on a job we finished', j, -2, 'callback', 'possible'); }
  { const j = await job([-100, -2]); await answer(ann, j, -100, 'fixed'); await why('over 90 days later is not one', j, -2, 'other_return'); }
  { const j = await job([-9, -2]); await why('last visit has no answer', j, -2, 'other_return');
    await db.q(`insert into parts (hcp_job_id,job_number,part_number,description,status,created_at) select hcp_job_id,job_number,'X','x','received',now()-interval '6 days' from jobs where id=$1`, [j]); await why('no answer, but a part came for it', j, -2, 'part_install'); }
  { const j = await job([-2], { tags: ['Install'] }); await why('booked as an install', j, -2, 'install'); }
  { const j = await job([-2], { description: 'Dishwasher Installation' }); await why('called an installation', j, -2, 'install'); }
  { const j = await job([-2], { description: 'Reinstalled pump leaks' }); await why('a word that only holds "install"', j, -2, 'first'); }
  { const one = await job([-9], { job_number: '8800-1' }), two = await job([-2], { job_number: '8800-2' }); await answer(ann, one, -9, 'needs_part'); await why('the return trip booked as a new job', two, -2, 'part_install'); }
  { const one = await job([-2], { job_number: '8801-1' }), two = await job([-2], { job_number: '8801-2' }); await answer(ann, one, -2, 'needs_part'); await why('a second appliance on the same day', two, -2, 'first'); }

  // ---- callbacks: an admin decides
  const cb = await job([-3, -1], { tags: ['Possible callback'] }); await why('marked at booking', cb, -3, 'callback', 'possible');
  await refused('a technician cannot take it off', db.as(ann, 'select set_visit_why($1,$2,$3)', [await job([0], { tags: ['Possible callback'] }), await D(0), 'first']), /only an admin/);
  await refused('the office cannot take it off', db.as(csr, 'select set_visit_why($1,$2,$3)', [cb, await D(-3), 'first']), /only an admin/);
  for (const [k, p] of Object.entries({ office: csr, manager: mgr, technician: ann, stock, pending, 'no code': noCode })) await refused(`${k} cannot confirm it`, db.as(p, 'select confirm_callback($1,$2,true)', [cb, await D(-3)]), /admin/i);
  await db.as(jake, 'select confirm_callback($1,$2,true)', [cb, await D(-3)]); await why('confirmed', cb, -3, 'callback', 'yes');
  await answer(ann, cb, -3, 'no_one_home'); await why('nobody home: the next try keeps the answer', cb, -1, 'callback', 'yes');
  await db.as(jake, 'select confirm_callback($1,$2,false)', [cb, await D(-3)]); await why('turned down', cb, -3, 'first', 'no');
  await refused('not every visit can be made one', db.as(jake, 'select confirm_callback($1,$2,true)', [a, await D(-1)]), /not marked/);

  // ---- changing why
  const set = async (who, id, d, w) => db.as(who, 'select set_visit_why($1,$2,$3)', [id, await D(d), w]);
  await set(ann, a, -1, 'other_return'); await why('the technician corrects it', a, -1, 'other_return'); await set(csr, a, -1, null); await why('and it can go back', a, -1, 'part_install');
  await refused('another technician cannot', set(bob, a, -1, 'first'), /own visits/);
  await refused('not a day with no visit', set(csr, a, -4, 'first'), /own visits/);
  await refused('not a made-up reason', set(csr, a, -1, 'zzz'), /check/);
  for (const [k, p] of Object.entries({ stock, pending, 'no code': noCode })) await refused(`${k} cannot`, set(p, a, -1, 'first'), /own visits/);
  await refused('signed out cannot', set(anon, a, -1, 'first'), /permission/);

  // ---- how it ended
  { const r = await row(a, -9); ok('a tap counts while the report is a draft', r.outcome === 'needs_part' && r.answered_by === 'Ann', r); }
  const shared = await job([-5]); await db.q(`update jobs set tech_hcp_ids='{e1,e9}' where id=$1`, [shared]);
  await answer(ann, shared, -5, 'fixed', { status: 'sent' }); await answer(jake, shared, -5, 'diagnosed');
  ok('two technicians count once, the lead tech\'s answer stands', (await db.as(csr, 'select * from visit_results($1)', [await D(-5)])).filter((r) => r.job_id === shared).length === 1 && (await row(shared, -5)).outcome === 'diagnosed');
  const moved = await job([-6]); await answer(ann, moved, -6, 'no_one_home'); await db.q('update job_visits set start_at = now() + interval \'3 days\' where job_id=$1', [moved]);
  ok('an answered visit stays on its day after the calendar moves it', (await row(moved, -6))?.outcome === 'no_one_home' && !(await row(moved, 3)).due);
  const gone = await job([-6], { canceled_at: new Date() }); ok('a canceled visit is left out', !(await row(gone, -6)));
  const quiet = await job([-4]); ok('no answer yet, and it was due', (await row(quiet, -4)).due && !(await row(quiet, -4)).outcome);
  const fill = async (who, id, d, o) => db.as(who, 'select set_visit_outcome($1,$2,$3)', [id, await D(d), o]);
  for (const [k, p] of Object.entries({ technician: ann, stock, 'no code': noCode })) await refused(`${k} cannot fill in for the office`, fill(p, quiet, -4, 'fixed'), /office/);
  await fill(csr, quiet, -4, 'fixed'); ok('the office fills in a missing answer', (await row(quiet, -4)).outcome === 'fixed' && (await row(quiet, -4)).answered_by === 'Cam');
  await answer(ann, quiet, -4, 'diagnosed'); ok('the technician\'s own answer wins', (await row(quiet, -4)).outcome === 'diagnosed');
  await refused('and the office cannot write over it', fill(csr, quiet, -4, 'fixed'), /already/);
  await refused('not for a visit still to come', fill(csr, moved, 3, 'fixed'), /no visit/);
  await refused('an unknown answer is refused', answer(ann, quiet, -4, 'zzz'), /check/);

  // ---- the count, on a day of its own
  const day = -20, put = async (o, x = {}) => { const j = await job([day], x); if (o) await answer(ann, j, day, o); return j; };
  await put('fixed'); await put('needs_part'); await put('return_visit'); await put('diagnosed'); await put('declined'); await put('quote_given'); await put('no_one_home'); await put('other'); await put(null);
  const c1 = await put('fixed', { tags: ['Possible callback'] }); await put('needs_part', { tags: ['Possible callback'] });
  { const j = await job([day - 7, day]); await answer(ann, j, day - 7, 'needs_part'); await answer(ann, j, day, 'fixed'); }
  { const j = await job([day - 7, day]); await answer(ann, j, day - 7, 'needs_part'); await answer(ann, j, day, 'no_one_home'); }
  await db.as(jake, 'select confirm_callback($1,$2,true)', [c1, await D(day)]);
  const want = { visits: 13, answered: 12, finished: 3, part_installs: 1, callbacks: 1, callbacks_to_confirm: 1, first_needs_trip: 2, diagnostic_only: 3, no_one_home: 2, other_answers: 1 };
  for (const [k, p] of Object.entries({ office: csr, manager: mgr, admin: jake })) { const [r] = await db.as(p, 'select * from daily_visit_counts($1)', [await D(day)]); delete r.work_date; ok(`the day adds up, for ${k}`, JSON.stringify(r) === JSON.stringify(want), r); }
  ok('a range gives one row per day', (await db.as(csr, 'select * from daily_visit_counts($1,$2)', [await D(-9), await D(0)])).length > 3);

  // ---- who may look
  for (const [k, p] of Object.entries({ technician: ann, stock, pending, 'no code': noCode })) ok(`${k} gets no counts`, !(await db.as(p, 'select * from daily_visit_counts($1)', [await D(day)])).length);
  for (const [k, p] of Object.entries({ stock, pending, 'no code': noCode, 'another technician': bob })) ok(`${k} gets no visits`, !(await db.as(p, 'select * from visit_results($1,$2)', [await D(-30), await D(0)])).length);
  const mine = await job([0]); ok('a technician sees their own visit today', (await db.as(ann, 'select * from visit_results($1)', [await D(0)])).some((r) => r.job_id === mine));
  ok('but not old ones', !(await db.as(ann, 'select * from visit_results($1)', [await D(day)])).length);
  for (const f of ['visit_results(current_date)', 'daily_visit_counts(current_date)']) await refused(`signed out cannot call ${f}`, db.as(anon, `select * from ${f}`), /permission/);
  for (const [k, p] of Object.entries({ office: csr, manager: mgr, admin: jake, technician: ann })) {
    await refused(`${k} cannot write to the table directly`, db.as(p, 'insert into visit_facts (job_id,work_date,why) values ($1,current_date,$2)', [a, 'first']), /permission/);
    await refused(`${k} cannot use the inner save`, db.as(p, `select visit_fact_save($1,current_date,'why','first')`, [a]), /permission/);
  }
  ok('office reads corrections', (await db.as(csr, 'select * from visit_facts')).length > 0);
  ok('technicians and no-code sign-ins do not', !(await db.as(ann, 'select * from visit_facts')).length && !(await db.as(noCode, 'select * from visit_facts')).length);
  await refused('signed out does not', db.as(anon, 'select * from visit_facts'), /permission/);

  // ---- the job status
  { const j = await job([-3]); await answer(ann, j, -3, 'diagnosed', { status: 'sent' }); const [s] = await db.as(csr, 'select * from job_statuses($1)', [[j]]); ok('diagnostic only closes the job', s.status === 'paid', s.status); }
});
