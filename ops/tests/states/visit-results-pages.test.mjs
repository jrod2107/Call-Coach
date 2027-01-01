// How each visit ended, on the real pages: tapped on Home, filled in on End of day, counted in the Daily summary.
// SHOTS=<folder> also saves pictures of the pages.
import { freshDb, suite, ok } from './lib.mjs';
import { openPage, closeBrowser } from './browser.mjs';

await suite('visit results on the pages', async () => { try {
  const db = await freshDb();
  const tess = await db.person('Tess', 'tech', { hcp_employee_id: 'e1' }), jake = await db.person('Ada', 'admin', { hcp_employee_id: 'e9', lead_tech: true }), csr = await db.person('Cam', 'csr');
  const D = (d) => db.one(`select ((now() at time zone 'America/Chicago')::date + $1::int)::text d`, [d]).then((r) => r.d);
  let n = 9100;
  const job = async (who, visits, x = {}) => {                    // visits: [[day, minutes after midnight]]
    const num = String(++n), ids = x.techs || ['e1'], j = await db.one(`insert into jobs (hcp_job_id,job_number,customer_name,description,city,job_type,work_status,tech_hcp_ids,tech_names,tags) values ($1,$2,$3,'Washer','Austin','Washer','scheduled',$4,'{Tess}',$5) returning id`, ['h' + num, num, who, ids, x.tags || []]);
    for (const [i, [d, m]] of visits.entries()) await db.q(`insert into job_visits (id,job_id,start_at,arrival_window,tech_hcp_ids,tech_names) values ($1,$2,(($3::date + make_interval(mins=>$4)) at time zone 'America/Chicago'),120,$5,'{Tess}')`, [num + '-' + i, j.id, await D(d), m, ids]);
    return j.id;
  };
  const back = await job('Sample Anders', [[-9, 60], [0, 1]]), next = await job('Sample Baker', [[0, 2]]), both = await job('Sample Cruz', [[0, 3]], { techs: ['e1', 'e9'] }), cb = await job('Sample Diaz', [[0, 4]], { tags: ['Possible callback'] });
  const old = await db.one(`insert into eod_reports (user_id,user_name,work_date) values ($1,'Tess',$2) returning id`, [tess.id, await D(-9)]); await db.q(`insert into eod_job_entries (report_id,job_id,outcome) values ($1,$2,'needs_part')`, [old.id, back]);
  const missed = await job('Sample Evans', [[-1, 600]]);
  const shot = async (t, name) => { if (process.env.SHOTS) await t.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const ready = (t) => t.until(() => S.day && S.day.jobs && !document.querySelector('.empty')?.textContent.includes('Loading'));
  const li = (who) => `.visits li:has-text("${who}")`, text = (t, who) => t.page.textContent(li(who));
  const today = async (id) => db.q(`select e.outcome,e.paid,r.status from eod_job_entries e join eod_reports r on r.id=e.report_id where e.job_id=$1 and r.work_date=$2`, [id, await D(0)]);

  { // ----- Home, as the technician
    const t = await openPage(db, tess, 'home/'); await ready(t);
    ok('no page error', !t.errors.length, t.errors);
    ok('the first visit with no answer is open', /How did it end/.test(await text(t, 'Anders')) && !/How did it end/.test(await text(t, 'Baker')));
    ok('it knows why', /Part install/.test(await text(t, 'Anders')) && /First visit/.test(await text(t, 'Baker')) && /Possible callback/.test(await text(t, 'Diaz')));
    ok('a possible callback has no Change button', !(await t.page.$(`${li('Diaz')} [data-v="why"]`)) && !!(await t.page.$(`${li('Baker')} [data-v="why"]`)));
    await shot(t, 'home-open');
    await t.page.click(`${li('Anders')} button:text-is("Done, nothing needed")`); await t.until(() => /Payment/.test(document.querySelector('.visits').textContent));
    ok('one tap is saved, in a draft', JSON.stringify(await today(back)) === JSON.stringify([{ outcome: 'fixed', paid: 'not_due', status: 'draft' }]), await today(back));
    await t.page.click(`${li('Anders')} button:text-is("Collected")`); await t.until(() => /Payment: Collected/.test(document.querySelector('.visits').textContent));
    ok('then the payment', (await today(back))[0].paid === 'yes'); ok('the next visit opens', /How did it end/.test(await text(t, 'Baker')));
    await t.js(([a, b]) => Promise.all([answer(a, { outcome: 'needs_part' }), answer(a, { outcome: 'diagnosed' }), answer(b, { outcome: 'return_visit' })]), [next, cb]);
    ok('quick taps make one answer each, and the last one stands', (await today(next)).length === 1 && (await today(next))[0].outcome === 'diagnosed' && (await today(cb))[0].outcome === 'return_visit');
    await t.js(() => render());
    await t.page.click(`${li('Cruz')} button:text-is("Covered by Ada")`); await t.until(() => /Covered by Ada/.test(document.querySelector('.visits li:nth-child(3) .res .pill.good')?.textContent));
    ok('a shared job can be left to the lead tech', (await today(both))[0].outcome === 'covered');
    await t.page.click(`${li('Baker')} [data-v="why"]`); await t.page.click(`${li('Baker')} button:text-is("New appliance install")`); await t.until(() => /New appliance install/.test(document.querySelector('.visits li:nth-child(2) .res .pill.info')?.textContent));
    ok('a wrong reason is corrected', (await db.one('select why from visit_facts where job_id=$1', [next])).why === 'install');
    ok('the card counts them', /4 of 4 jobs filled in/.test(await t.page.textContent('.eod'))); await shot(t, 'home-done');
    ok('still no page error', !t.errors.length, t.errors); await t.close();
  }
  { // ----- End of day opens with them
    const t = await openPage(db, tess, 'eod/'); await t.until(() => S.jobs.length && !S.loading);
    const txt = await t.page.textContent('#app'); ok('End of day has the answers in it', /4 of 4 jobs filled in/.test(txt) && await t.page.getAttribute(`[data-job="${next}"] button:text-is("Diagnostic only")`, 'aria-pressed') === 'true', txt.slice(0, 300));
    ok('no page error', !t.errors.length, t.errors); await shot(t, 'eod-mine'); await t.close();
  }
  { // ----- a report started elsewhere, and one already sent
    const t = await openPage(db, tess, 'home/'); await ready(t); await t.js(() => { S.day.rep = null; S.day.ent = {}; });
    ok('a report and answer made on another device are used, not doubled', await t.js((j) => answer(j, { outcome: 'fixed' }), cb) && (await today(cb)).length === 1 && (await today(cb))[0].outcome === 'fixed');
    await db.q(`update eod_reports set status='sent', sent_at=now() where user_id=$1`, [tess.id]);
    ok('nothing is saved over a sent report', !(await t.js((j) => answer(j, { outcome: 'other' }), cb)) && /already sent/.test(await t.toast()) && (await today(cb))[0].outcome === 'fixed', await t.toast());
    await t.js(() => load()); await t.until(() => S.day && S.day.rep && S.day.rep.status === 'sent'); ok('a sent day only shows', !(await t.page.$('.res button')) && /How it ended/.test(await text(t, 'Diaz'))); await t.close();
  }
  { // ----- the office
    const t = await openPage(db, csr, 'home/'); await t.until(() => S.counts); const h = await t.page.textContent('#app');
    ok('Home says a visit has no answer', /Visits in the last 7 days with no answer/.test(h), h.slice(0, 400)); await t.close();
    const o = await openPage(db, csr, 'eod/'); await o.until(() => S.sum.counts && !S.loading);
    const r = await o.page.textContent('#results'); ok('the day in numbers', /4 visits on/.test(r) && /3 of 4 answered/.test(r), r.slice(0, 300));
    ok('the missing ones are listed', /No answer yet \(2\)/.test(r) && /Evans/.test(r) && /Cruz/.test(r)); ok('the office cannot confirm a callback', /Waiting for an admin/.test(r) && !(await o.page.$('[data-a="cb"]')));
    await shot(o, 'summary-office');
    await o.page.selectOption(`select[data-job="${missed}"]`, 'no_one_home'); await o.until(() => /No answer yet \(1\)/.test(document.getElementById('results').textContent));
    ok('the office fills one in', (await db.one('select office_outcome from visit_facts where job_id=$1', [missed])).office_outcome === 'no_one_home'); ok('no page error', !o.errors.length, o.errors); await o.close();
  }
  { // ----- the admin confirms
    const t = await openPage(db, jake, 'eod/'); await t.until(() => S.sum.counts && !S.loading); await t.page.click('[data-a="cb"][data-v="1"]'); await t.until(() => !document.querySelector('[data-a="cb"]'));
    ok('a confirmed callback is counted', (await db.as(jake, 'select callbacks from daily_visit_counts($1)', [await D(0)]))[0].callbacks === 1 && !t.errors.length, t.errors); await shot(t, 'summary-admin');
    await t.page.click('[data-a="day"]'); await t.until(() => !S.loading && S.sum.counts); ok('a day in the table opens that day', await t.js(() => S.date) !== await D(0)); await t.close();
  }
  { // ----- before the database part is live
    const off = { onDb: async (r, u) => /rpc\/(visit_results|daily_visit_counts)$/.test(u.pathname) ? Response.json({ message: 'no function' }, { status: 404 }) : null };
    const t = await openPage(db, tess, 'home/', off); await ready(t); ok('Home still works without the new functions', /Anders/.test(await t.page.textContent('.visits')) && !t.errors.length); await t.close();
    const o = await openPage(db, csr, 'eod/', off); await o.until(() => !S.loading && S.sum.jobs.length); ok('so does the Daily summary', !(await o.page.$('#results')) && /jobs on the schedule/.test(await o.page.textContent('#app')) && !o.errors.length); await o.close();
  }
} finally { await closeBrowser(); } });
