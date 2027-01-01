// The database's own rules for which moves are allowed: parts, stock, work orders, triage. Run as each role.
import { suite, freshDb, ok, refused } from './lib.mjs';

await suite('Database rules', async () => {
  const db = await freshDb();
  const tech = await db.person('Tess', 'tech'), csr = await db.person('Cora', 'csr'), lead = await db.person('Lee', 'csr', { parts_lead: true }), admin = await db.person('Ada', 'admin');
  const loc = (await db.one(`select id from stock_locations limit 1`))?.id || (await db.one(`insert into stock_locations (name) values ('Shop') returning id`)).id;
  const part = async (status, more = {}) => { const c = { job_number: '100', part_number: 'WP1', status, ...more }; return (await db.one(`insert into parts (${Object.keys(c)}) values (${Object.keys(c).map((_, i) => '$' + (i + 1))}) returning id`, Object.values(c))).id; };
  const setPart = (who, id, status) => db.as(who, 'update parts set status=$2 where id=$1 returning status', [id, status]);
  const statusOf = async (t, id) => (await db.one(`select status from ${t} where id=$1`, [id])).status;

  // ---- parts
  for (const from of ['need_to_order', 'ordered', 'backordered', 'shipped', 'ready_for_pickup', 'cancelled', 'credited', 'returned', 'stocked'])
    await refused(`a technician cannot mark a part installed when it is ${from}`, setPart(tech, await part(from), 'installed'));
  for (const from of ['installed', 'cancelled', 'credited', 'stocked']) await refused(`a technician cannot mark a part not used when it is ${from}`, setPart(tech, await part(from), 'returned'));
  ok('a technician can mark a received part installed', (await setPart(tech, await part('received'), 'installed'))[0].status === 'installed');
  ok('a technician can mark a received part not used', (await setPart(tech, await part('received'), 'returned'))[0].status === 'returned');
  ok('the office can still move a part by hand', (await setPart(csr, await part('installed'), 'received'))[0].status === 'received');
  await refused('the office still cannot cancel a part without the parts lead role', setPart(csr, await part('ordered'), 'cancelled'), /parts lead/);
  ok('a parts lead can', (await setPart(lead, await part('ordered'), 'cancelled')).length === 1);
  {
    const id = await part('received', { qty: 2 }); await db.as(csr, `select part_to_stock($1,$2)`, [id, loc]);
    await refused('a part that became stock cannot go back on the Parts desk', setPart(admin, id, 'returned'));
    await db.as(csr, `select part_to_stock($1,$2)`, [id, loc]).catch(() => {});
    ok('so one part can never become stock twice', Number((await db.one('select count(*) n from stock_items where source_part_id=$1', [id])).n) === 2);
  }
  {
    const id = await part('received', { vendor_other: 'Corner Parts' }); await db.as(csr, `select part_to_stock($1,$2)`, [id, loc]);
    ok('a typed-in vendor name is kept when a part becomes stock', (await db.one('select vendor from stock_items where source_part_id=$1', [id])).vendor === 'Corner Parts');
  }

  // ---- stock
  const item = async (status, more = {}) => { const c = { part_number: 'WP1', location_id: loc, status: 'in_stock', ...more }; const id = (await db.one(`insert into stock_items (${Object.keys(c)}) values (${Object.keys(c).map((_, i) => '$' + (i + 1))}) returning id`, Object.values(c))).id;
    if (status !== 'in_stock') await db.q(`update stock_items set status=$2, held_job=case when $2='held' then '100' end, used_job=case when $2='used' then '100' end, sold_price=case when $2='sold' then 50 end where id=$1`, [id, status]); return id; };
  await db.q(`insert into stock_catalog (part_number) values ('WP1') on conflict do nothing`);
  const setItem = (who, id, sql) => db.as(who, `update stock_items set ${sql} where id=$1 returning *`, [id]);
  for (const from of ['sold', 'removed', 'used']) await refused(`a technician cannot put a ${from} item back in stock`, setItem(tech, await item(from), `status='in_stock'`));
  await refused('a technician cannot use a sold item', setItem(tech, await item('sold'), `status='used', used_job='200'`));
  ok('a technician can hold, release and use', (await (async () => { const id = await item('in_stock'); await setItem(tech, id, `status='held', held_job='200'`); await setItem(tech, id, `status='in_stock'`); return setItem(tech, id, `status='used', used_job='200'`); })())[0].status === 'used');
  {
    const id = await item('in_stock', { purpose: 'ebay', ebay_listed_on: '2026-12-01', ebay_price: 60 }); await setItem(csr, id, `status='sold', sold_price=55`);
    const r = (await setItem(csr, id, `status='in_stock'`))[0];
    ok('a sold item put back in stock is no longer sold or listed', r.sold_on === null && r.sold_price === null && r.ebay_listed_on === null, r);
  }

  // ---- work orders
  const intake = async () => (await db.one(`insert into intakes (outcome) values ('job') returning id`)).id;
  const wo = async (status, more = {}) => { const c = { source_name: 'Sample PM', status, ...more }; return (await db.one(`insert into work_orders (${Object.keys(c)}) values (${Object.keys(c).map((_, i) => '$' + (i + 1))}) returning id`, Object.values(c))).id; };
  const setWo = (who, id, sql, a = []) => db.as(who, `update work_orders set ${sql} where id=$1 returning *`, [id, ...a]);
  const linked = async (status) => wo(status, { intake_id: await intake(), hcp_job_number: '500' });
  ok('a draft can be confirmed', (await setWo(csr, await wo('draft'), `status='new'`))[0].status === 'new');
  ok('a draft can be turned away', (await setWo(csr, await wo('draft'), `status='cancelled'`))[0].status === 'cancelled');
  await refused('a draft nobody reviewed cannot be booked', setWo(csr, await wo('draft'), `status='booked', intake_id=$2`, [await intake()]));
  await refused('a draft nobody reviewed cannot go to contacting', setWo(csr, await wo('draft'), `status='contacting'`));
  await refused('a cancelled work order cannot be booked by a page left open', setWo(csr, await wo('cancelled'), `status='booked', intake_id=$2, hcp_job_number='900'`, [await intake()]));
  await refused('a cancelled work order cannot be closed', setWo(csr, await linked('cancelled'), `status='done'`));
  await refused('a booked work order cannot fall back to contacting while its intake is linked', setWo(csr, await linked('booked'), `status='contacting'`));
  await refused('a closed work order cannot be booked again onto another intake', setWo(csr, await linked('done'), `status='booked', intake_id=$2`, [await intake()]));
  ok('new to contacting to booked to closed to booked still works', await (async () => { const id = await wo('new'); await setWo(csr, id, `status='contacting'`); await setWo(csr, id, `status='booked', intake_id=$2, hcp_job_number='7'`, [await intake()]); await setWo(csr, id, `status='done'`); return (await setWo(csr, id, `status='booked'`))[0].status; })() === 'booked');
  ok('a job linked by hand can be unlinked', (await (async () => { const id = await wo('new'); await setWo(csr, id, `status='booked', hcp_job_number='7', booked_no_intake_by='Cora'`); return setWo(csr, id, `status='contacting', hcp_job_number=null, booked_no_intake_by=null`); })())[0].status === 'contacting');
  {
    const id = await wo('draft'); await setWo(csr, id, `status='cancelled'`);
    await refused('a draft that was turned away cannot skip its review when reopened', setWo(csr, id, `status='contacting'`));
    ok('it goes back to review instead', (await setWo(csr, id, `status='draft'`))[0].status === 'draft');
    const b = await linked('done'); await setWo(csr, b, `status='cancelled'`);
    ok('a closed work order that was cancelled reopens as booked', (await setWo(csr, b, `status='booked'`))[0].status === 'booked');
    const c = await wo('contacting'); await setWo(csr, c, `status='cancelled'`); ok('one being contacted reopens as contacting', (await setWo(csr, c, `status='contacting'`))[0].status === 'contacting');
    const old = await wo('cancelled'); ok('one cancelled before this rule still reopens', (await setWo(csr, old, `status='contacting'`))[0].status === 'contacting');
  }
  await refused('paid needs an invoice date', setWo(csr, await linked('booked'), `paid_on='2026-12-20'`));
  await refused('an invoice needs a linked job', setWo(csr, await wo('new'), `invoice_sent_on='2026-12-20'`));
  ok('invoice then paid works', (await setWo(csr, await linked('booked'), `invoice_sent_on='2026-12-20', paid_on='2026-12-21'`)).length === 1);

  // ---- triage
  const job = (await db.one(`insert into jobs (hcp_job_id, job_number, work_status, scheduled_start) values ('h9','J9','scheduled',now()) returning id`)).id;
  await db.as(csr, `insert into job_triage (job_id, status, parts_call) values ($1,'triaged','none')`, [job]);
  await refused('a triaged job always says whether it needs parts', db.as(csr, `update job_triage set parts_call=null where job_id=$1`, [job]));
  ok('putting it back on the list still works', (await db.as(csr, `update job_triage set status='needs', parts_call=null where job_id=$1 returning status`, [job]))[0].status === 'needs');

  await refused('an order already booked to a job by hand cannot be given an intake as well', (async () => { const id = await wo('new'); await setWo(csr, id, `status='booked', hcp_job_number='7', booked_no_intake_by='Cora'`); return setWo(csr, id, `intake_id=$2`, [await intake()]); })(), /already linked/);

  // ---- the new table and functions are for the server only
  await db.q(`insert into hcp_job_requests (key, state) values ('k1','asking')`);
  const people = { pending: await db.person('Pia', 'pending'), technician: tech, 'stock helper': await db.person('Sam', 'stock'), office: csr, 'parts lead': lead, manager: await db.person('Mona', 'csr', { manager: true }), admin };
  const closed = [`select * from hcp_job_requests`, `insert into hcp_job_requests (key, state) values ('k2','made')`, `update hcp_job_requests set state='made'`, `delete from hcp_job_requests`,
    `select replace_job_visits(array['${job}']::uuid[], '[]'::jsonb, now())`, `select triage_replace_ai_parts('${job}', '[]'::jsonb)`];
  for (const [who, person] of Object.entries(people)) for (const sql of closed) await refused(`${who} cannot run: ${sql.slice(0, 44)}`, db.as(person, sql), /permission denied/);
  for (const sql of closed) await refused(`signed out cannot run: ${sql.slice(0, 44)}`, db.as({ jwt: 'anon' }, sql), /permission denied/);
  ok('nothing in the request record changed', (await db.one(`select count(*)::int n, min(state) s from hcp_job_requests`)).s === 'asking');
  void statusOf;
});
