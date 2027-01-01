// Job statuses on the real pages (To book, Jobs, Settings), signed in as made-up staff, against the throwaway database.
// SHOTS=<folder> also saves pictures of the pages, for a preview.
import { freshDb, suite, ok } from './lib.mjs';
import { openPage, closeBrowser } from './browser.mjs';

await suite('job statuses on the pages', async () => { try {
  const db = await freshDb();
  const csr = await db.person('Cam', 'csr'), mgr = await db.person('Max', 'csr', { manager: true }), tech = await db.person('Tess', 'tech', { hcp_employee_id: 'e1' });
  const at = (day, h = 10) => db.one(`select ((((now() at time zone 'America/Chicago')::date + $1::int) + make_interval(hours => $2)) at time zone 'America/Chicago') t`, [day, h]).then((r) => r.t);
  let n = 9000; const ids = {};
  const job = async (who, what, visits, x = {}) => {
    const num = String(++n), v = await Promise.all(visits.map((d, i) => at(d, 9 + (n % 5))));
    const j = await db.one(`insert into jobs (hcp_job_id,job_number,customer_name,description,city,work_status,scheduled_start,scheduled_end,arrival_window,tech_hcp_ids,tech_names,hcp_created_at)
      values ($1,$2,$3,$4,'Austin',$5,$6,$7,120,'{e1}','{Tess Sample}',now()-make_interval(days=>$8)) returning id`, ['h' + num, num, who, what, v.length ? 'scheduled' : 'needs scheduling', v[0] || null, v.at(-1) || null, x.age || 6]);
    for (let i = 0; i < v.length; i++) await db.q('insert into job_visits (id,job_id,start_at,arrival_window,tech_hcp_ids,tech_names) values ($1,$2,$3,120,$4,$5)', [num + '-' + i, j.id, v[i], '{e1}', '{Tess Sample}']);
    delete x.age; for (const [k, val] of Object.entries(x)) await db.q(`update jobs set ${k}=$1 where id=$2`, [val, j.id]);
    return ids[who] = j.id;
  };
  const report = async (id, day, outcome) => {
    const r = await db.one(`insert into eod_reports (user_id,user_name,work_date,status,sent_at) values ($1,'Tess',(now() at time zone 'America/Chicago')::date+$2::int,'sent',$3) on conflict (user_id,work_date) do update set status='sent' returning id`, [tech.id, day, await at(day, 17)]);
    await db.q('insert into eod_job_entries (report_id,job_id,outcome) values ($1,$2,$3)', [r.id, id, outcome]);
  };
  const part = (id, no, d, status, days) => db.q(`insert into parts (hcp_job_id,job_number,customer_name,appliance,part_number,description,status,created_at,received_on,eta)
    select hcp_job_id,job_number,customer_name,'Washer',$2,$3,$4::text,now()-make_interval(days=>$5),case when $4::text='received' then current_date-1 end,case when $4::text<>'received' then current_date+3 end from jobs where id=$1`, [id, no, d, status, days]);

  await report(await job('Sample Anders', 'Washer does not drain', [-6]), -6, 'needs_part'); await part(ids['Sample Anders'], 'WP-1001', 'Drain pump', 'received', 5);
  await report(await job('Sample Baker', 'Refrigerator not cooling', [-4]), -4, 'needs_part'); await part(ids['Sample Baker'], 'WR-2002', 'Fan motor', 'ordered', 4);
  await report(await job('Sample Cruz', 'Dryer noisy', [-3]), -3, 'return_visit');
  await report(await job('Sample Diaz', 'Oven will not heat', [-2]), -2, 'no_one_home');
  await report(await job('Sample Evans', 'Dishwasher leaking', [-2]), -2, 'quote_given');
  await report(await job('Sample Foster', 'Ice maker stopped', [-1]), -1, 'other');
  await job('Sample Grant', 'Cooktop will not light', [], { age: 5 });
  await job('Sample Hill', 'Freezer frost', [], { age: 9, tags: ['Awaiting prepayment'] });
  await job('Sample Irwin', 'Washer will not spin', [1]); await job('Sample Jones', 'Range hood', [1], { tags: ['Possible callback'] });
  await job('Sample Kelly', 'Dryer no heat', [0], { work_status: 'in progress', started_at: new Date() });
  await job('Sample Lopez', 'Oven door', [0], { work_status: 'complete unrated', completed_at: await at(0, 16), total_cents: 31500, balance_cents: 31500 });
  await job('Sample Moore', 'Microwave', [-9]);
  await db.q(`insert into intakes (csr,outcome,customer,units,note) values ('Cam','lead','{"first":"Sample","last":"Nash","phone":"5125550100","cityTxt":"Round Rock"}','[{"app":"Dryer"}]','Wanted to talk it over first')`);
  const shot = async (t, name, opt = {}) => { if (process.env.SHOTS) await t.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true, ...opt }); };
  const inSec = (t, id) => t.js((i) => document.getElementById(i)?.textContent || '', id);
  const loaded = (t) => t.until(() => S.loaded && !S.loading && !/Loading…/.test(document.getElementById('app').textContent));

  // ----- To book
  {
    const t = await openPage(db, csr, 'tobook/'); await loaded(t);
    ok('no page error', !t.errors.length && !(await t.js(() => S.err)), [t.errors, await t.js(() => S.err)]);
    const again = await inSec(t, 'parts');
    ok('return visits are in one list', ['Anders', 'Baker', 'Cruz', 'Diaz'].every((x) => again.includes(x)), again);
    ok('the one with its part here is first', again.indexOf('Anders') < again.indexOf('Baker') && /Part is here, call to book/.test(again));
    ok('each job is listed once', (await t.js(() => document.getElementById('app').textContent.split('Sample Anders').length - 1)) === 1);
    ok('with the reason', /Part installation/.test(again) && /Follow-up visit/.test(again) && /No one was home/.test(again));
    const wait = await inSec(t, 'waiting'); ok('jobs with no date', wait.includes('Grant') && wait.includes('No reason given yet') && wait.includes('Waiting on prepayment'), wait);
    const calls = await inSec(t, 'calls'); ok('quotes and calls to follow up', calls.includes('Evans') && calls.includes('Nash'), calls);
    ok('"other" asks what happened', (await inSec(t, 'asked')).includes('Foster'));
    ok('a job with no word is not pushed here', !(await t.js(() => document.getElementById('app').textContent)).includes('Moore'));
    await t.js(() => { document.getElementById('next').open = true; }); await shot(t, 'to-book');
    // give a reason
    await t.page.click(`#waiting .item:has-text("Sample Grant") [data-a="jsopen"]`);
    await t.page.selectOption('.jsform select', { label: 'Waiting on the customer' }); await t.page.fill('.jsform input[name=note]', 'Calls back Friday'); await shot(t, 'to-book-form');
    await t.page.click('.jsform button[type=submit]'); await t.until(() => /Calls back Friday/.test(document.getElementById('waiting').textContent) && !S.saving && !S.loading);
    ok('the reason and note are saved', /Waiting on the customer.*Cam.*Calls back Friday/s.test(await inSec(t, 'waiting')), await inSec(t, 'waiting'));
    // lost needs a note
    await t.page.click(`#calls .item:has-text("Sample Evans") [data-a="jsopen"]`); await t.page.selectOption('.jsform select', 'lost|'); await t.page.click('.jsform button[type=submit]');
    ok('lost asks why', /Say why/.test(await inSec(t, 'calls'))); await t.page.fill('.jsform input[name=note]', 'Bought a new one'); await t.page.click('.jsform button[type=submit]');
    await t.until(() => !/Sample Evans/.test(document.getElementById('calls').textContent)); ok('and then it leaves the list', !(await inSec(t, 'calls')).includes('Evans'));
    // confirm
    await t.page.click(`#next .item:has-text("Sample Irwin") [data-v="confirmed"]`); await t.until(() => /Confirmed appointment/.test(document.getElementById('next').textContent));
    ok('a visit can be confirmed', /1 of 2 confirmed/.test(await inSec(t, 'next')), await inSec(t, 'next'));
    // the marks that were there before still work
    await t.page.click(`#parts .item:has-text("Sample Anders") [data-st="confirmed"]`); await t.page.click('.mform button[type=submit]'); await t.until(() => /Sample Anders/.test(document.getElementById('confirmed').textContent));
    ok('"Confirmed ready to book" still moves it up', !(await inSec(t, 'parts')).includes('Anders'));
    ok('still no page error', !t.errors.length, t.errors); await t.close();
  }
  { // a mark left from an earlier visit
    await db.q(`insert into booking_marks (kind,item_key,state) select 'job',job_number,'scheduled' from jobs where id=$1`, [ids['Sample Cruz']]);
    await db.q(`alter table booking_marks disable trigger all`); await db.q(`update booking_marks set set_at=now()-interval '2 days' where state='scheduled'`);
    const t = await openPage(db, csr, 'tobook/'); await loaded(t); ok('an old "Already scheduled" does not hide a job with no visit', (await inSec(t, 'parts')).includes('Cruz')); await t.close();
  }
  { // before the database part is live
    const t = await openPage(db, csr, 'tobook/', { onDb: async (r, u) => u.pathname.endsWith('/rpc/job_statuses') ? Response.json({ message: 'no function' }, { status: 404 }) : null }); await loaded(t);
    ok('without statuses the page still lists parts and calls, and says so', (await t.js(() => document.getElementById('app').textContent)).includes('Sample Anders') && (await inSec(t, 'calls')).includes('Nash') && /job statuses/.test(await t.js(() => S.err))); await t.close();
  }
  for (const [w, name] of [[390, 'phone'], [1200, 'wide']]) {
    const t = await openPage(db, csr, 'tobook/'); await t.page.setViewportSize({ width: w, height: 844 }); await loaded(t);
    ok(`no sideways scrolling, ${name}`, await t.js(() => document.documentElement.scrollWidth <= innerWidth), await t.js(() => document.documentElement.scrollWidth));
    if (w === 390) await shot(t, 'to-book-phone', { fullPage: false }); await t.close();
  }

  // ----- Jobs
  {
    const t = await openPage(db, csr, 'jobs/'); await t.until(() => Object.keys(S.stBy).length > 8);
    const text = await t.js(() => document.getElementById('app').textContent); ok('today shows the Hub status', /In progress/.test(text) && /Work done, not paid/.test(text), text.slice(0, 400)); await shot(t, 'jobs');
    await t.js((id) => openJob(id), ids['Sample Moore']); await t.until(() => document.querySelector('#dlg [data-a="jsopen"]')); ok('no word shows as No update', /No update/.test(await t.js(() => document.getElementById('dlg').textContent)));
    await t.page.click('#dlg [data-a="jsopen"]'); await t.page.selectOption('#dlg .jsform select', { label: 'Callback' }); await t.page.click('#dlg .jsform button[type=submit]');
    await t.until(() => /Needs a reschedule/.test(document.getElementById('dlg').textContent) && !document.querySelector('#dlg .jsform')); ok('the office can say what is next from the job', /Callback.*set by Cam/s.test(await t.js(() => document.getElementById('dlg').textContent)), await t.js(() => document.getElementById('dlg').textContent));
    await t.js((id) => openJob(id), ids['Sample Jones']); await t.until(() => document.querySelector('#dlg [data-v="asked_to_move"]')); ok('a booked job cannot be moved by hand', !(await t.js(() => !!document.querySelector('#dlg [data-a="jsopen"]')))); await shot(t, 'job-open', { fullPage: false });
    await t.page.click('#dlg [data-v="asked_to_move"]'); await t.until(() => /Customer asked to move it/.test(document.getElementById('dlg').textContent)); ok('asked to move it shows', /Scheduled.*Customer asked to move it/s.test(await t.js(() => document.getElementById('dlg').textContent)));
    ok('no page error on Jobs', !t.errors.length, t.errors); await t.close();
  }
  {
    const t = await openPage(db, tech, 'jobs/'); await t.until(() => Object.keys(S.stBy).length > 0); await t.js((id) => openJob(id), ids['Sample Irwin']); await t.until(() => /Status/.test(document.getElementById('dlg').textContent));
    ok('a technician sees the status and cannot change it', /Confirmed appointment/.test(await t.js(() => document.getElementById('dlg').textContent)) && !(await t.js(() => !!document.querySelector('#dlg [data-a="answer"],#dlg [data-a="jsopen"]'))) && !t.errors.length, t.errors); await t.close();
  }

  // ----- Settings
  {
    const t = await openPage(db, mgr, 'settings/'); await t.until(() => S.jsr.length > 5); await t.page.click('[data-a="jsradd"][data-k="waiting"]'); await t.page.fill('#jsrLabel', 'Waiting on the weather'); await t.page.click('[data-a="jsrsave"]');
    await t.until(() => S.jsr.some((r) => r.label === 'Waiting on the weather')); ok('a manager adds a reason', await t.js(() => S.jsr.some((r) => r.label === 'Waiting on the weather')));
    if (process.env.SHOTS) await t.page.locator('h3:has-text("Job status reasons")').scrollIntoViewIfNeeded(); await shot(t, 'settings', { fullPage: false });
    await t.js(() => document.querySelector(`[data-a="jsrflip"]`).click()); await t.until(() => S.jsr.some((r) => !r.active)); ok('and turns it off', await t.js(() => S.jsr.filter((r) => !r.active).length === 1)); ok('no page error on Settings', !t.errors.length, t.errors); await t.close();
    const c = await openPage(db, csr, 'settings/'); await c.until(() => !S.loading); ok('the office does not see the editor', !(await c.js(() => document.getElementById('app').textContent)).includes('Job status reasons')); await c.close();
  }
} finally { await closeBrowser(); } });
