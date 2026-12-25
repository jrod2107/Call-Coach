// End of day: sending a report, retrying it, updating it later, and two technicians on one job.
import { suite, freshDb, loadFunction, call, bearer, world, ok, refused, wait } from './lib.mjs';

await suite('End of day', async () => {
  const send = await loadFunction('eod-send', { CUSTOMER_WATCH_WEBHOOK_URL: 'https://watch.test/hook' });
  const update = await loadFunction('eod-update', { CUSTOMER_WATCH_WEBHOOK_URL: 'https://watch.test/hook' });

  // Two technicians, one shared job (J1) and one job of Ann's own (J2).
  async function day({ onPost, onWatch, dbHook } = {}) {
    const db = await freshDb();
    const ann = await db.person('Ann', 'tech', { hcp_employee_id: 'e1' }), bob = await db.person('Bob', 'tech', { hcp_employee_id: 'e2' });
    const jobs = {};
    for (const [n, techs] of [['J1', ['e1', 'e2']], ['J2', ['e1']]])
      jobs[n] = (await db.one(`insert into jobs (hcp_job_id, job_number, customer_name, tech_hcp_ids, work_status, scheduled_start) values ($1,$2,'Sample Customer',$3,'scheduled',now()) returning id`, ['h' + n, n, techs])).id;
    const hcp = { notes: {}, posts: 0, watch: [] };           // what Housecall Pro and Customer Watch really hold
    world(db, {
      'api.housecallpro.com': async (req, u) => {
        const job = u.pathname.split('/')[2], list = (hcp.notes[job] ||= []);
        if (req.method === 'GET') return Response.json({ id: job, notes: list.map((content) => ({ content })) });
        hcp.posts++; const { content } = await req.json(), n = hcp.posts;
        return (onPost && (await onPost({ n, job, content, save: () => list.push(content) }))) || (list.push(content), Response.json({}, { status: 201 }));
      },
      'watch.test': async (req) => { const { text } = await req.json(), n = hcp.watch.length + 1; const r = onWatch && (await onWatch({ n, text })); if (r) return r; hcp.watch.push(text); return Response.json({}); },
    }, dbHook && ((req, u) => dbHook(req, u)));
    const report = async (who, lines) => {
      const [r] = await db.as(who, `insert into eod_reports (user_name, work_date) values ($1,'2026-12-21') returning id`, [who.name]);
      for (const [job, l] of Object.entries(lines)) await db.as(who, `insert into eod_job_entries (report_id, job_id, outcome, paid, note, close_out, covered_by) values ($1,$2,$3,$4,$5,$6,$7)`,
        [r.id, jobs[job], l.outcome || 'fixed', l.paid || 'yes', l.note || '', l.close_out || '', l.covered_by || null]);
      return r.id;
    };
    const lines = (id) => db.q('select e.*, j.job_number from eod_job_entries e join jobs j on j.id = e.job_id where report_id = $1 order by j.job_number', [id]);
    return { db, ann, bob, jobs, hcp, report, lines, send: (who, id) => call(send, { report_id: id }, bearer(who)), update: (who, b) => call(update, b, bearer(who)) };
  }

  // ---- sending
  {
    const d = await day(); const id = await d.report(d.ann, { J1: { note: 'Fan replaced' }, J2: { paid: 'no' } });
    const r = await d.send(d.ann, id);
    ok('a normal send reaches every job once and Customer Watch once', r.body.ok && d.hcp.notes.hJ1.length === 1 && d.hcp.notes.hJ2.length === 1 && d.hcp.watch.length === 1, r.body);
    await d.send(d.ann, id);
    ok('sending again adds nothing', d.hcp.posts === 2 && d.hcp.watch.length === 1, d.hcp);
  }
  {
    const d = await day({ onPost: async () => { await wait(60); }, onWatch: async () => { await wait(60); } });
    const id = await d.report(d.ann, { J1: { paid: 'no' }, J2: {} });
    await Promise.all([d.send(d.ann, id), d.send(d.ann, id), d.send(d.ann, id)]);
    ok('three sends at the same moment still add one note per job', d.hcp.notes.hJ1.length === 1 && d.hcp.notes.hJ2.length === 1, d.hcp.notes);
    ok('three sends at the same moment post to Customer Watch once', d.hcp.watch.length === 1, d.hcp.watch.length);
    ok('and every line ends as sent', (await d.lines(id)).every((l) => l.hcp_note_status === 'sent'));
  }
  {
    // The note is saved in Housecall Pro but the answer is lost on the way back.
    const d = await day({ onPost: async ({ n, save }) => { if (n === 1) { save(); throw new TypeError('connection lost'); } } });
    const id = await d.report(d.ann, { J1: {}, J2: {} });
    const r = await d.send(d.ann, id), l = await d.lines(id);
    ok('a lost answer on one job does not stop the others', d.hcp.notes.hJ1?.length === 1 && d.hcp.notes.hJ2?.length === 1, { r, notes: d.hcp.notes });
    ok('the job with the lost answer is shown as failed, the report as sent', l.filter((x) => x.hcp_note_status === 'failed').length === 1 && (await d.db.one('select status from eod_reports')).status === 'sent', l.map((x) => x.hcp_note_status));
    await d.send(d.ann, id);
    ok('trying again finds the note already there and does not add a second', d.hcp.notes.hJ1.length === 1 && d.hcp.notes.hJ2.length === 1 && (await d.lines(id)).every((x) => x.hcp_note_status === 'sent'), d.hcp.notes);
  }
  {
    // The note went in, then the Hub could not save that it did.
    let broken = false;
    const d = await day({ onPost: async ({ save }) => { save(); broken = true; return Response.json({}, { status: 201 }); },
      dbHook: async (req, u) => { if (broken && req.method === 'PATCH' && u.pathname.endsWith('/eod_job_entries')) { broken = false; return Response.json({ message: 'down' }, { status: 500 }); } } });
    const id = await d.report(d.ann, { J2: {} });
    await d.send(d.ann, id);
    await d.db.q(`update eod_job_entries set hcp_note_claimed_at = now() - interval '10 minutes' where hcp_note_claimed_at is not null`).catch(() => {});
    const r = await d.send(d.ann, id);
    ok('a note the Hub failed to record is not added twice', d.hcp.notes.hJ2.length === 1 && r.body.ok, { notes: d.hcp.notes, r: r.body });
  }
  {
    let release; const gate = new Promise((r) => { release = r; });
    const d = await day({ onPost: async () => { await gate; } }); const id = await d.report(d.ann, { J2: { note: 'First' } });
    const going = d.send(d.ann, id); await wait(150);
    const changed = await d.db.as(d.ann, `update eod_job_entries set note = 'Changed while sending' where report_id = $1 returning id`, [id]);
    release(); await going;
    ok('a report cannot be changed while it is being sent', changed.length === 0 && (await d.lines(id))[0].note === 'First', changed);
  }
  {
    let fail = true;
    const d = await day({ onWatch: async () => fail ? Response.json({}, { status: 503 }) : null }); const id = await d.report(d.ann, { J2: { paid: 'no' } });
    await d.send(d.ann, id); const held = await d.db.one('select watch_posted_at, watch_error from eod_reports'); fail = false; await d.send(d.ann, id);
    ok('a Customer Watch post that failed is kept and goes out on the next try', !held.watch_posted_at && /503/.test(held.watch_error) && d.hcp.watch.length === 1, { held, n: d.hcp.watch.length });
  }

  {
    let down = true;
    const d = await day({ onPost: async () => down ? Response.json({}, { status: 500 }) : null }); const id = await d.report(d.ann, { J2: {} });
    await d.send(d.ann, id); down = false; await d.db.q(`update jobs set scheduled_start = now() + interval '20 days'`);
    await d.send(d.ann, id);
    ok('a failed note can still be retried after the job moves off the technician\'s own days', (await d.lines(id))[0].hcp_note_status === 'sent', await d.lines(id));
  }

  // ---- updating a sent report
  {
    let down = true;
    const d = await day({ onPost: async () => down ? Response.json({}, { status: 500 }) : null }); const id = await d.report(d.ann, { J2: { outcome: 'needs_part', note: 'Needs a pump' } });
    await d.send(d.ann, id); const [e] = await d.lines(id); down = false;
    await d.update(d.ann, { entry_id: e.id, outcome: 'fixed', paid: 'yes', note: 'Went back and fitted it' });
    await d.send(d.ann, id);
    const first = d.hcp.notes.hJ2.find((n) => /^End of day report/.test(n));
    ok('a first note that failed goes in later as it was written, not mixed with the update', /Needs a part/.test(first) && /Needs a pump/.test(first), first);
  }
  {
    const d = await day(); const bobs = await d.report(d.bob, { J1: { note: 'Bob did it' } });
    const id = await d.report(d.ann, { J1: { outcome: 'covered', covered_by: d.bob.id } });
    await d.send(d.ann, id); await d.send(d.bob, bobs); const [e] = await d.lines(id);
    await d.update(d.ann, { entry_id: e.id, outcome: 'return_visit', paid: 'no', note: 'I am going back' }); await d.send(d.ann, id);
    ok('updating a covered job adds the update only, no extra first note', d.hcp.notes.hJ1.length === 2 && d.hcp.notes.hJ1.filter((n) => /^End of day report/.test(n)).length === 1, d.hcp.notes.hJ1);
  }
  {
    const d = await day({ onPost: async () => { await wait(40); } }); const id = await d.report(d.ann, { J2: {} }); await d.send(d.ann, id); const [e] = await d.lines(id);
    const b = { entry_id: e.id, update_key: '7b0c1c8e-9a51-4a8f-8a9c-0d8a3d1f2b11', outcome: 'return_visit', paid: 'no', note: 'Leaking again' };
    await Promise.all([d.update(d.ann, b), d.update(d.ann, b)]); await d.update(d.ann, b);
    ok('the same update pressed three times is saved, noted and posted once', Number((await d.db.one('select count(*) n from eod_job_updates')).n) === 1 && d.hcp.notes.hJ2.length === 2 && d.hcp.watch.length === 1, { notes: d.hcp.notes.hJ2, watch: d.hcp.watch.length });
    const u = await d.db.one('select id from eod_job_updates');
    await d.db.q(`update eod_job_updates set hcp_note_status='failed', watch_status='failed'`); d.hcp.notes.hJ2.pop();
    await Promise.all([d.update(d.ann, { update_id: u.id }), d.update(d.ann, { update_id: u.id })]);
    ok('two retries of a failed update at once send it once', d.hcp.notes.hJ2.length === 2 && d.hcp.watch.length === 2, { notes: d.hcp.notes.hJ2, watch: d.hcp.watch.length });
  }
  {
    let down = false;
    const d = await day({ onPost: async () => down ? Response.json({}, { status: 500 }) : null }); const id = await d.report(d.ann, { J2: {} }); await d.send(d.ann, id); const [e] = await d.lines(id);
    down = true; const first = await d.update(d.ann, { entry_id: e.id, outcome: 'return_visit', paid: 'no', note: 'Going back' });
    down = false; await d.update(d.ann, { entry_id: e.id, outcome: 'fixed', paid: 'yes', note: 'All done' });
    await d.update(d.ann, { update_id: first.body.update_id });
    const late = d.hcp.notes.hJ2.at(-1);
    ok('an old update sent late does not claim to be the result now', /Going back/.test(late) && !/Result now/.test(late), late);
    ok('and the report keeps the newest result', (await d.lines(id))[0].outcome === 'fixed');
  }

  // ---- two technicians on one job
  {
    const d = await day(); await d.report(d.ann, { J1: { outcome: 'covered', covered_by: d.bob.id } });
    await refused('two technicians cannot each say the other covers the job', d.report(d.bob, { J1: { outcome: 'covered', covered_by: d.ann.id } }), /covered/i);
  }
  {
    const d = await day();
    const both = await Promise.allSettled([d.report(d.ann, { J1: { outcome: 'covered', covered_by: d.bob.id } }), d.report(d.bob, { J1: { outcome: 'covered', covered_by: d.ann.id } })]);
    ok('not even when both press it at the same moment', both.filter((x) => x.status === 'fulfilled').length === 1, both.map((x) => x.status));
  }
});
