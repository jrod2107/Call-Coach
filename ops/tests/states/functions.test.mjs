// The other server functions, run twice at once, cut off half way, or given one bad item: the mail collector, the job
// copy from Housecall Pro, triage drafts, and making a job in Housecall Pro.
import { suite, freshDb, loadFunction, call, bearer, world, ok, wait } from './lib.mjs';

const b = (s) => Buffer.from(s).toString('base64url');
await suite('Server functions', async () => {
  // ================= mail collector =================
  const collect = await loadFunction('work-order-collect', { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r' });
  async function mailbox({ mails, read, dbHook, onGmail, slow = 0 }) {
    const db = await freshDb();
    await db.q(`insert into collector_config (key,value) values ('token','tok'),('senders','pm.test'),('google_mailbox','hub@own.test'),('google_start_at','2026-12-20T00:00:00Z') on conflict (key) do update set value=excluded.value`);
    world(db, {
      'oauth2.googleapis.com': async () => Response.json({ access_token: 'at', scope: 'https://www.googleapis.com/auth/gmail.readonly' }),
      'gmail.googleapis.com': async (req, u) => {
        const id = u.pathname.split('/').pop(), full = u.searchParams.get('format') === 'full';
        const x = onGmail && onGmail(id, full); if (x) return x;
        if (id === 'messages') return Response.json({ messages: [...mails].reverse().map((m) => ({ id: m.id })) });
        const m = mails.find((y) => y.id === id);
        return Response.json({ id, internalDate: String(Date.parse(m.at)), payload: { mimeType: 'text/plain', headers: [['From', m.from || 'PM <orders@pm.test>'], ['Subject', m.subject || 'Work order'], ['Message-ID', `<${id}@pm>`]].map(([name, value]) => ({ name, value })), body: { data: b(m.text || 'Dryer not heating') } } });
      },
      '/functions/v1/work-order-read': async () => { if (slow) await wait(slow); return Response.json({ data: { is_work_order: true, source_name: 'Sample PM', source_ref: '', contacts: [{ name: 'Pat Sample' }], ...(read || {}) } }); },
      'geocoding.geo.census.gov': async () => Response.json({}),
    }, dbHook);
    return { db, run: () => call(collect, {}, { 'x-collector-token': 'tok' }), orders: () => db.q('select * from work_orders order by created_at'), log: () => db.q('select * from work_order_mail order by id') };
  }
  const M = (id, h, more) => ({ id, at: `2026-12-21T${h}:00:00Z`, ...more });
  {
    const m = await mailbox({ mails: [M('m1', 10)], slow: 80 });
    await Promise.all([m.run(), m.run()]);
    ok('two mail checks at once make one draft from one email', (await m.orders()).length === 1, (await m.orders()).length);
    const r = await m.run(); ok('and the next run is not locked out', r.body.configured === true && !r.body.busy, r.body);
  }
  {
    let once = true;
    const m = await mailbox({ mails: [M('m1', 10)], dbHook: async (req, u) => { if (once && req.method === 'POST' && u.pathname.endsWith('/work_order_mail')) { once = false; return Response.json({ message: 'down' }, { status: 500 }); } } });
    await m.run(); await m.run(); await m.run();
    ok('a draft whose email could not be logged is not made a second time', (await m.orders()).length === 1 && (await m.log())[0]?.outcome === 'draft', { n: (await m.orders()).length, log: await m.log() });
  }
  {
    const m = await mailbox({ mails: [M('bad', 10), M('good', 11)], onGmail: (id, full) => id === 'bad' && full ? Response.json({ error: { message: 'Backend error' } }, { status: 500 }) : null });
    for (let i = 0; i < 4; i++) await m.run();
    const o = await m.orders();
    ok('one email that can never be opened does not hold up the ones after it', o.some((w) => w.mail_message_id === '<good@pm>' || w.contact_name === 'Pat Sample'), o.length);
    ok('and it is still saved as a draft to check by hand', o.some((w) => /^Not read automatically/.test(w.notes || '')), o.map((w) => w.notes));
  }
  {
    const m = await mailbox({ mails: [M('a', '09'), M('bad', 10), M('good', 11)], onGmail: (id, full) => id === 'bad' && !full ? Response.json({ error: { message: 'x' } }, { status: 500 }) : null });
    await m.run(); ok('mail before one that cannot even be listed is still handled', (await m.orders()).length >= 1, (await m.orders()).length);
    for (let i = 0; i < 3; i++) await m.run();
    ok('after three tries it is reported as unreadable and the rest goes on', (await m.orders()).length === 2 && (await m.log()).some((x) => x.outcome === 'error' && x.attempts === 3), await m.log());
  }
  {
    const m = await mailbox({ mails: [M('m1', 10, { subject: 'Work order 555' })], read: { source_ref: '555' } });
    await m.db.q(`insert into work_orders (source_name, source_ref, status) values ('Sample PM','555','cancelled')`);
    await m.run(); const o = await m.orders();
    ok('a cancelled work order that is sent again comes up for review', o.length === 2 && o[1].status === 'draft' && /cancelled/.test(o[1].notes || ''), o.map((x) => [x.status, x.notes]));
  }
  {
    const m = await mailbox({ mails: [M('m1', 10)], read: { source_ref: '555' } });
    await m.db.q(`insert into work_orders (source_name, source_ref, status, created_at) values ('Sample PM','555','cancelled', now() - interval '1 day'), ('Sample PM','555','contacting', now())`);
    await m.run(); const l = await m.log(), o = await m.orders();
    ok('a repeat is noted on the open work order, not on an old cancelled one', o.length === 2 && l[0].work_order_id === o.find((x) => x.status === 'contacting').id, l);
  }

  {
    // The older Microsoft connection reads several inboxes. The same email in two of them, and two runs at once.
    const old = await loadFunction('work-order-collect', { MS_TENANT_ID: 't', MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's' }), db = await freshDb();
    await db.q(`insert into collector_config (key,value) values ('token','tok'),('senders','pm.test'),('mailboxes','a@own.test,b@own.test'),('start_at','2026-12-20T00:00:00Z') on conflict (key) do update set value=excluded.value`);
    world(db, {
      'login.microsoftonline.com': async () => Response.json({ access_token: 'at' }),
      'graph.microsoft.com': async (_r, u) => { await wait(20);
        return Response.json(/messages$/.test(u.pathname) ? { value: [{ id: 'g1', internetMessageId: '<g1@pm.test>', from: { emailAddress: { address: 'jobs@pm.test', name: 'PM' } }, subject: 'WO 7', receivedDateTime: '2026-12-21T10:00:00Z' }] }
          : { subject: 'WO 7', body: { content: 'Fridge warm' }, receivedDateTime: '2026-12-21T10:00:00Z' }); },
      '/functions/v1/work-order-read': async () => Response.json({ data: { is_work_order: true, source_name: 'PM', source_ref: '7', contacts: [{ name: 'Sam Sample' }] } }),
    });
    const run = () => call(old, {}, { 'x-collector-token': 'tok' }); await Promise.all([run(), run()]); const last = await run();
    const got = await db.q('select status, mail_message_id from work_orders');
    ok('Microsoft mail: two inboxes and two runs at once make one draft', got.length === 1 && got[0].status === 'draft', { got, last });
    ok('Microsoft mail: the next run is not held up', last.body?.configured === true && !last.body?.busy && last.body?.problems?.length === 0, last);
  }

  // ================= job copy =================
  const sync = await loadFunction('jobs-sync');
  const iso = (d, h = 15) => { const t = new Date(Date.now() + d * 864e5); t.setUTCHours(h, 0, 0, 0); return t.toISOString(); };
  const J = (id, start, more = {}) => ({ id, invoice_number: id.toUpperCase(), work_status: start ? 'scheduled' : 'needs scheduling', schedule: start ? { scheduled_start: start, scheduled_end: new Date(Date.parse(start) + 36e5).toISOString() } : {}, assigned_employees: [], customer: {}, address: {}, notes: [], ...more });
  async function hcpJobs(jobs, { dbHook, appts, onList } = {}) {
    const db = await freshDb(); await db.q(`insert into collector_config (key,value) values ('jobs_sync_token','tok') on conflict (key) do update set value='tok'`);
    const asked = [];
    world(db, { 'api.housecallpro.com': async (req, u) => {
      asked.push(u.pathname);
      if (u.pathname === '/jobs') { if (onList) await onList(u);
        const min = u.searchParams.get('scheduled_end_min'), max = u.searchParams.get('scheduled_start_max');
        return Response.json({ jobs: min ? jobs.filter((j) => j.schedule.scheduled_start && j.schedule.scheduled_end >= min && j.schedule.scheduled_start <= max) : [], total_pages: 1 }); }
      const id = u.pathname.split('/')[2]; if (/appointments/.test(u.pathname)) return Response.json({ appointments: (appts || {})[id] || [] });
      const j = jobs.find((x) => x.id === id); return j ? Response.json(j) : Response.json({}, { status: 404 });
    } }, dbHook);
    return { db, asked, run: () => call(sync, {}, { 'x-sync-token': 'tok' }), job: (id) => db.one('select * from jobs where hcp_job_id=$1', [id]), visits: () => db.q('select * from job_visits') };
  }
  {
    const jobs = [J('j1', iso(1)), J('j2', iso(2)), J('j3', iso(3)), J('j4', iso(3))]; const w = await hcpJobs(jobs); await w.run();
    jobs[0].schedule = {}; jobs[0].work_status = 'needs scheduling';                                  // taken off the schedule
    Object.assign(jobs[1], J('j2', iso(90)));                                                          // moved past the window
    jobs.splice(2, 1);                                                                                  // deleted
    const n = w.asked.length; await w.run();
    ok('a job taken off the schedule stops showing its old date', (await w.job('j1')).scheduled_start === null && (await w.job('j1')).work_status === 'needs scheduling', await w.job('j1'));
    ok('a job moved months out shows its new date', new Date((await w.job('j2')).scheduled_start) > new Date(Date.now() + 60 * 864e5));
    ok('a job deleted in Housecall Pro is marked deleted', !!(await w.job('j3')).deleted_at);
    ok('their old visits are gone and other jobs are untouched', (await w.visits()).length === 2 && !(await w.job('j4')).deleted_at, (await w.visits()).length);
    ok('only the jobs that went missing are asked for one by one', w.asked.slice(n).filter((p) => /^\/jobs\/j\d$/.test(p)).length === 3, w.asked.slice(n));
  }
  {
    const jobs = [J('j1', iso(1))]; let bad = false;
    const w = await hcpJobs(jobs, { dbHook: async (req, u) => bad && req.method === 'POST' && /job_visits/.test(u.pathname) ? Response.json({ message: 'down' }, { status: 500 }) : null });
    await w.run(); bad = true; await w.run();
    ok('a visit update that fails half way keeps the visits there were', (await w.visits()).length === 1, (await w.visits()).length);
  }
  {
    const jobs = [J('j1', iso(1))], w = await hcpJobs(jobs); await w.run(); const id = (await w.job('j1')).id;
    const put = (h, at) => w.db.one(`select replace_job_visits(array[$1::uuid], $2::jsonb, $3) n`, [id, JSON.stringify([{ id: 'job:j1', job_id: id, start_at: iso(1, h), end_at: null }]), at]);
    const t = Date.now() + 60000; await put(18, new Date(t).toISOString()).catch(() => {}); await put(9, new Date(t - 30000).toISOString()).catch(() => {});
    ok('a slower, older read does not put an old visit time back', new Date((await w.visits())[0].start_at).getUTCHours() === 18, await w.visits());
  }

  // ================= triage =================
  const triage = await loadFunction('job-triage', { ANTHROPIC_API_KEY: 'k' });
  async function bench(answer) {
    const db = await freshDb(); const csr = await db.person('Cora', 'csr'); const asked = [];
    await db.q(`insert into collector_config (key,value) values ('triage_token','tok') on conflict (key) do update set value='tok'`);
    world(db, { 'api.anthropic.com': async (req) => { const t = JSON.stringify(await req.json()); asked.push(t); const r = answer(t); await wait(60); return r; } });
    const job = async (n, d) => (await db.one(`insert into jobs (hcp_job_id, job_number, work_status, scheduled_start, description) values ($1,$1,'scheduled',$2,$3) returning id`, [n, iso(d), 'Unit ' + n])).id;
    return { db, csr, asked, job, one: (id) => call(triage, { job_id: id }, bearer(csr)), auto: () => call(triage, { auto: true }, { 'x-sync-token': 'tok' }) };
  }
  const says = (o) => Response.json({ content: [{ text: JSON.stringify(o) }] });
  {
    const t = await bench(() => says({ summary: 's', detail: 'd', parts: [{ part_number: 'A1', description: 'Belt', qty: 1 }, { part_number: 'A2', description: 'Motor', qty: 1 }] })), id = await t.job('t1', 2);
    const r = await Promise.all([t.one(id), t.one(id), t.one(id)]);
    ok('drafting one job three times at once leaves one set of suggestions', Number((await t.db.one('select count(*) n from job_triage_parts')).n) === 2, { n: (await t.db.one('select count(*) n from job_triage_parts')).n, r: r.map((x) => x.body) });
  }
  {
    const t = await bench((q) => /Unit bad/.test(q) ? Response.json({}, { status: 400 }) : says({ summary: 's', detail: 'd', parts: [] }));
    for (let i = 0; i < 6; i++) await t.job('bad' + i, 1); const good = await t.job('good', 3);
    await t.auto(); await t.auto();
    ok('jobs that always fail do not keep the others from being drafted', !!(await t.db.one('select ai_at from job_triage where job_id=$1', [good]))?.ai_at);
  }

  // ---- the AI account is empty, or has reached the monthly limit set on it ----
  const EMPTY = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
  const CAPPED = 'You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.';
  const turnedAway = (message) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 });
  for (const [what, message, said] of [['is out of credit', EMPTY, /out of credit/], ['has reached its monthly limit', CAPPED, /monthly limit/]]) {
    {
      const t = await bench(() => turnedAway(message)); for (let i = 0; i < 3; i++) await t.job('j' + i, 1);
      const r = await t.auto();
      ok(`triage stops at the first job when the AI account ${what}`, t.asked.length === 1, t.asked.length);
      ok(`and says the AI account ${what}`, r.body.errors.length === 1 && said.test(r.body.errors[0]), r.body);
      ok('and no job is marked as failed for it', Number((await t.db.one('select count(*) n from job_triage where ai_failed_at is not null')).n) === 0);
    }
    for (const [fn, body] of [['work-order-read', { text: 'Dryer not heating' }], ['invoice-read', { files: [{ media_type: 'image/png', data: 'AAAA' }] }], ['label-read', { file: { media_type: 'image/png', data: 'AAAA' } }]]) {
      const db = await freshDb(), boss = await db.person('Ada', 'admin'), read = await loadFunction(fn, { ANTHROPIC_API_KEY: 'k' });
      world(db, { 'api.anthropic.com': async () => turnedAway(message) });
      const r = await call(read, body, bearer(boss));
      ok(`${fn} says the AI account ${what}`, r.status === 402 && said.test(r.body.error), r);
    }
  }

  // ================= making a job in Housecall Pro =================
  const hcp = await loadFunction('hcp');
  async function desk(onMake) {
    const db = await freshDb(); const csr = await db.person('Cora', 'csr'), tech = await db.person('Tess', 'tech'), made = []; let tries = 0;
    world(db, { 'api.housecallpro.com': async (req, u) => {
      if (req.method === 'POST' && u.pathname === '/jobs') { const body = await req.json(); tries++; const save = () => { const j = { id: 'job_' + (made.length + 1), invoice_number: String(9000 + made.length), created_at: new Date().toISOString(), customer: { id: body.customer_id }, notes: body.notes ? [{ content: body.notes }] : [] }; made.push(j); return j; };
        return (await onMake?.({ n: tries, body, save })) || Response.json(save(), { status: 201 }); }
      if (u.pathname === '/jobs') return Response.json({ jobs: made.filter((j) => j.customer.id === u.searchParams.get('customer_id')) });
      const j = made.find((x) => u.pathname === '/jobs/' + x.id); return j ? Response.json(j) : Response.json({}, { status: 404 });
    } });
    return { db, made, csr, tech, make: (job, who = csr) => call(hcp, { action: 'job_create', payload: { job } }, bearer(who)) };
  }
  const job = { customer_id: 'cus_1', address_id: 'adr_1', notes: 'WORK ORDER: Dryer' };
  {
    const d = await desk(async () => { await wait(50); }); const r = await Promise.all([d.make(job), d.make(job)]);
    ok('two requests for the same job at once make one job', d.made.length === 1, { n: d.made.length, r: r.map((x) => x.status) });
    ok('and nobody is told it failed when it was made', r.some((x) => x.status === 200 && x.body.id === 'job_1') && r.every((x) => x.status === 200 || x.status === 409), r);
  }
  {
    const d = await desk(async ({ n, save }) => { if (n === 1) { save(); throw new TypeError('connection lost'); } });
    await d.make({ ...job, job_fields: { business_unit_id: 'bu_1' } }).catch(() => {}); const r = await d.make(job);
    ok('a lost answer followed by the retry without the business unit makes one job', d.made.length === 1 && r.body.id === 'job_1' && r.body.invoice_number === '9000', { n: d.made.length, r });
  }
  {
    const d = await desk(async ({ body }) => body.job_fields ? Response.json({ error: 'bad unit' }, { status: 422 }) : null);
    await d.make({ ...job, job_fields: { business_unit_id: 'bu_x' } }); const r = await d.make(job);
    ok('a job Housecall Pro turned down can be asked for again at once', d.made.length === 1 && r.status === 200, { n: d.made.length, r });
    const other = await d.make({ ...job, notes: 'WORK ORDER: Washer' }); ok('a different job for the same customer is made as its own job', other.status === 200 && d.made.length === 2);
    await d.db.q(`update hcp_job_requests set asked_at = date_trunc('second', now()) - interval '1 hour'`).catch(() => {}); await d.make(job);
    ok('the same words an hour later are a new job', d.made.length === 3, d.made.length);
    ok('no customer details are kept in the record of requests', !/Dryer|cus_1|adr_1/.test(JSON.stringify(await d.db.q('select * from hcp_job_requests').catch(() => []))));
    ok('a technician still cannot make jobs', (await d.make(job, d.tech)).status === 401);
  }
});
