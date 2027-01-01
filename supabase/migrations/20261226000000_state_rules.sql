-- State rules: the moves that must never happen are refused by the database, and work that is sent outside the Hub
-- is claimed first so it goes out once. The full picture (states, rules, tables of moves) is in docs/state-machines.md.
--
-- What changes:
--   1. Parts: a technician can mark only a RECEIVED part installed or not used. A part moved to stock stays there.
--   2. Stock: a technician cannot bring back a used, sold or removed item. Sold details never stay on an unsold item.
--   3. Work orders: only the moves in the table in docs/state-machines.md. An email draft cannot skip its review.
--   4. Triage: "triaged" always comes with an answer about parts. Claude's suggestions are swapped in one step.
--   5. End of day: a note is claimed before it is sent. Two technicians cannot each say the other covers a job.
--   6. Mail collector: one run at a time, and one work order per email.
--   7. Job visits are swapped in one step. An older read never replaces a newer one.
--   8. Housecall Pro jobs: a record of each request, so the same job is not made twice.
-- Security: no signed-in person gets any new right. The new functions and the new table are for the service key only.
-- Nothing is deleted. Works with the server functions from before this change as well as the new ones.

-- ---------- 1. Parts ----------
CREATE OR REPLACE FUNCTION public.parts_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare office boolean;
begin
  if auth.uid() is null then return new; end if;  -- SQL editor or service role
  office := public.has_role('csr','admin');
  if tg_op = 'INSERT' then
    new.requested_by := auth.uid();
    select coalesce(nullif(display_name,''), email) into new.requested_by_name from public.profiles where id = auth.uid();
    if not office then
      new.status := 'need_to_order'; new.vendor_id := null; new.vendor_other := null; new.po_number := null; new.vendor_order_no := null;
      new.tracking_number := null; new.list_price := null; new.cost := null; new.sell_price := null; new.eta := null;
      new.ordered_on := null; new.received_on := null; new.return_by := null; new.credited_on := null;
    end if;
    return new;
  end if;
  if not office then
    if (new.job_number, new.hcp_job_id, new.customer_name, new.part_number, new.qty, new.vendor_id, new.vendor_other, new.po_number, new.vendor_order_no,
        new.tracking_number, new.list_price, new.cost, new.sell_price, new.eta, new.ordered_on, new.received_on, new.return_by, new.credited_on, new.tag, new.label_printed_at)
       is distinct from
       (old.job_number, old.hcp_job_id, old.customer_name, old.part_number, old.qty, old.vendor_id, old.vendor_other, old.po_number, old.vendor_order_no,
        old.tracking_number, old.list_price, old.cost, old.sell_price, old.eta, old.ordered_on, old.received_on, old.return_by, old.credited_on, old.tag, old.label_printed_at) then
      raise exception 'Only office staff can change order details on a part.';
    end if;
    if new.status is distinct from old.status and new.status not in ('installed','returned') then
      raise exception 'Technicians can only mark a part installed or not used.';
    end if;
    -- Only a part that is here can be used or sent back. A page left open can hold an old picture of it.
    if new.status is distinct from old.status and old.status <> 'received' then
      raise exception 'This part is not marked received any more, so it cannot be changed here. Refresh the page, or ask the office.';
    end if;
  end if;
  -- A part that became stock lives on the Stock page from then on. Moving it here again would count it twice.
  if old.status = 'stocked' and new.status is distinct from old.status then
    raise exception 'This part was moved to stock. Change it on the Stock page.';
  end if;
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' and not public.is_parts_lead() then
    raise exception 'Only a parts lead, manager or admin can cancel a part.';
  end if;
  return new;
end $function$;

CREATE OR REPLACE FUNCTION public.part_to_stock(p_part uuid, p_location uuid, p_purpose text DEFAULT 'keep'::text, p_bin text DEFAULT NULL::text)
 RETURNS text[]
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare p public.parts; pn text; vend text; tags text[];
begin
  if not public.has_role('csr','admin') then raise exception 'Only office staff can move a job part into stock.'; end if;
  select * into p from public.parts where id = p_part for update;
  if not found then raise exception 'That part was not found.'; end if;
  if p.status not in ('received','returned') then
    raise exception 'Only a part that has been received and not installed can be moved into stock.';
  end if;
  pn := upper(btrim(p.part_number));
  vend := coalesce(nullif(p.vendor_other,''), (select v.name from public.vendors v where v.id = p.vendor_id));

  insert into public.stock_catalog (part_number, description) values (pn, coalesce(p.description,''))
  on conflict (part_number) do update set description = excluded.description where public.stock_catalog.description = '';

  with ins as (
    insert into public.stock_items (part_number, location_id, bin, purpose, cost, vendor, source_part_id, notes)
    select pn, p_location, nullif(btrim(coalesce(p_bin, p.bin, '')), ''), p_purpose, p.cost, vend, p.id,
           'From Parts desk tag ' || p.tag || ', ordered for job #' || p.job_number
    from generate_series(1, p.qty)
    returning tag)
  select array_agg(tag order by tag) into tags from ins;

  update public.parts set status = 'stocked' where id = p.id;
  return tags;
end $function$;

-- ---------- 2. Stock ----------
CREATE OR REPLACE FUNCTION public.stock_items_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare who text;
begin
  if auth.uid() is not null then
    select coalesce(nullif(display_name,''), email) into who from public.profiles where id = auth.uid();
  end if;
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.added_by := auth.uid(); new.added_by_name := who; end if;
  elsif auth.uid() is not null and not public.has_role('csr','admin','stock') then
    if (new.part_number, new.purpose, new.condition, new.cost, new.vendor, new.ebay_listed_on, new.ebay_price, new.sold_price, new.sold_on, new.tag, new.label_printed_at)
       is distinct from
       (old.part_number, old.purpose, old.condition, old.cost, old.vendor, old.ebay_listed_on, old.ebay_price, old.sold_price, old.sold_on, old.tag, old.label_printed_at) then
      raise exception 'Technicians can hold, release, move and use stock, but not change what a part is or what it cost.';
    end if;
    if new.status is distinct from old.status and new.status not in ('in_stock','held','used') then
      raise exception 'Technicians can only hold, release or use a part.';
    end if;
    if new.status is distinct from old.status and old.status not in ('in_stock','held') then
      raise exception 'This part is not in stock any more. Ask the office to put it back first.';
    end if;
  end if;

  if new.status = 'held' then
    if coalesce(btrim(new.held_job),'') = '' then raise exception 'A held part needs the job number it is held for.'; end if;
    if tg_op = 'INSERT' or old.status <> 'held' or new.held_job is distinct from old.held_job then
      new.held_at := now();
      if auth.uid() is not null then new.held_by := auth.uid(); new.held_by_name := who; end if;
    end if;
  else
    new.held_job := null; new.held_by := null; new.held_by_name := null; new.held_at := null;
  end if;
  if new.status = 'used' then
    if coalesce(btrim(new.used_job),'') = '' then raise exception 'A used part needs the job number it went on.'; end if;
    if new.used_on is null then new.used_on := current_date; end if;
  else
    new.used_job := null; new.used_on := null;
  end if;
  if new.status = 'sold' then
    if new.sold_on is null then new.sold_on := current_date; end if;
  else
    new.sold_on := null; new.sold_price := null;
    -- The listing ended with the sale, so a returned item starts again at "To list".
    if tg_op = 'UPDATE' and old.status = 'sold' then new.ebay_listed_on := null; new.ebay_price := null; end if;
  end if;
  return new;
end $function$;

-- ---------- 3. Work orders ----------
alter table public.work_orders add column cancelled_from text;        -- where it was when it was cancelled, so Reopen goes back there
alter table public.work_orders add column job_make_started_at timestamptz;  -- someone pressed "Create the job in Housecall Pro"
alter table public.work_orders add column mail_message_id text;       -- the email a draft was made from: one draft per email
create unique index work_orders_mail_message_id_key on public.work_orders (mail_message_id);

create function public.work_orders_moves() returns trigger language plpgsql set search_path to 'public' as $$
declare was_linked boolean; is_linked boolean; fine boolean;
begin
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    new.cancelled_from := case when new.status = 'cancelled' then old.status end;
  elsif tg_op = 'UPDATE' then new.cancelled_from := old.cancelled_from;
  end if;
  if auth.uid() is null then return new; end if;  -- the mail collector or the SQL editor
  is_linked := new.intake_id is not null or new.booked_no_intake_by is not null;
  if tg_op = 'UPDATE' then
    was_linked := old.intake_id is not null or old.booked_no_intake_by is not null;
    if new.status is distinct from old.status then
      fine := case old.status
        when 'draft' then new.status in ('new','cancelled')
        when 'new' then new.status in ('contacting','booked','cancelled')
        when 'contacting' then new.status in ('new','booked','cancelled')
        when 'booked' then new.status in ('done','cancelled') or (new.status in ('new','contacting') and not is_linked)
        when 'done' then new.status in ('booked','cancelled') and new.intake_id is not distinct from old.intake_id
        when 'cancelled' then case
          when old.cancelled_from = 'draft' then new.status = 'draft'
          when was_linked then new.status = 'booked' and new.intake_id is not distinct from old.intake_id
          else new.status in ('new','contacting') end
        else false end;
      if not fine then
        raise exception 'Work order % is % now, so this change was not made. Refresh the page and look at it again.', old.ref,
          case old.status when 'draft' then 'waiting for review' when 'new' then 'not contacted yet' when 'contacting' then 'being contacted'
            when 'done' then 'closed' else old.status end;
      end if;
    end if;
    if new.intake_id is not null and old.intake_id is null and old.booked_no_intake_by is not null and new.booked_no_intake_by is not null then
      raise exception 'Work order % is already linked to job #%.', old.ref, coalesce(old.hcp_job_number, '?');
    end if;
  end if;
  if is_linked and new.status in ('draft','new','contacting') then
    raise exception 'Work order % is linked to a job, so it is booked. Unlink the job first.', new.ref;
  end if;
  if new.invoice_sent_on is not null and not is_linked and (tg_op = 'INSERT' or new.invoice_sent_on is distinct from old.invoice_sent_on or was_linked) then
    raise exception 'Link the job before recording an invoice.';
  end if;
  if new.paid_on is not null and new.invoice_sent_on is null and (tg_op = 'INSERT' or (new.paid_on, new.invoice_sent_on) is distinct from (old.paid_on, old.invoice_sent_on)) then
    raise exception 'Add the date the invoice was sent before marking it paid.';
  end if;
  return new;
end $$;
revoke execute on function public.work_orders_moves() from public, anon, authenticated;
create trigger work_orders_moves before insert or update on public.work_orders for each row execute function public.work_orders_moves();

-- ---------- 4. Triage ----------
CREATE OR REPLACE FUNCTION public.job_triage_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare who text;
begin
  new.updated_at := now();
  if auth.uid() is null then return new; end if;  -- SQL editor or the job-triage function (service role)
  if tg_op = 'INSERT' then
    new.summary := null; new.detail := null; new.ai_at := null;
  else
    new.summary := old.summary; new.detail := old.detail; new.ai_at := old.ai_at;
  end if;
  if new.status = 'triaged' and new.parts_call is null then
    raise exception 'Say whether the job needs parts before marking it triaged.';
  end if;
  if new.status = 'triaged' and (tg_op = 'INSERT' or old.status is distinct from 'triaged') then
    select coalesce(nullif(display_name,''), email) into who from public.profiles where id = auth.uid();
    new.triaged_by := auth.uid(); new.triaged_by_name := who; new.triaged_at := now();
  elsif new.status = 'needs' then
    new.triaged_by := null; new.triaged_by_name := null; new.triaged_at := null;
  elsif tg_op = 'UPDATE' then
    new.triaged_by := old.triaged_by; new.triaged_by_name := old.triaged_by_name; new.triaged_at := old.triaged_at;
  end if;
  return new;
end $function$;

alter table public.job_triage add column ai_failed_at timestamptz;    -- the last automatic draft that failed; tried again a day later

create function public.triage_replace_ai_parts(p_job uuid, p_parts jsonb) returns integer language plpgsql set search_path to 'public' as $$
declare n integer;
begin
  perform 1 from public.job_triage where job_id = p_job for update;   -- two drafts of one job take turns
  delete from public.job_triage_parts where job_id = p_job and source = 'ai' and status = 'suggested';
  insert into public.job_triage_parts (job_id, source, added_by_name, part_number, description, why, qty)
    select p_job, 'ai', 'Claude', coalesce(x.part_number, ''), x.description, x.why, x.qty
      from jsonb_to_recordset(p_parts) as x(part_number text, description text, why text, qty integer);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.triage_replace_ai_parts(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.triage_replace_ai_parts(uuid, jsonb) to service_role;

-- ---------- 5. End of day ----------
-- "sending" means one call has taken this note and is adding it to Housecall Pro right now. If that call dies, another
-- may take over after two minutes, and it looks in Housecall Pro for the note before adding it.
alter table public.eod_job_entries drop constraint eod_job_entries_hcp_note_status_check;
alter table public.eod_job_entries add constraint eod_job_entries_hcp_note_status_check check (hcp_note_status in ('not_sent','sending','sent','failed','not_needed'));
alter table public.eod_job_entries add column hcp_note_claimed_at timestamptz;
alter table public.eod_job_entries add column hcp_note_text text;     -- the note exactly as first sent, so a retry sends the same words
alter table public.eod_reports add column watch_claimed_at timestamptz;
alter table public.eod_job_updates drop constraint eod_job_updates_hcp_note_status_check;
alter table public.eod_job_updates add constraint eod_job_updates_hcp_note_status_check check (hcp_note_status in ('not_sent','sending','sent','failed'));
alter table public.eod_job_updates add column hcp_note_claimed_at timestamptz;
alter table public.eod_job_updates drop constraint eod_job_updates_watch_status_check;
alter table public.eod_job_updates add constraint eod_job_updates_watch_status_check check (watch_status in ('not_sent','sending','posted','failed'));
alter table public.eod_job_updates add column watch_claimed_at timestamptz;

CREATE OR REPLACE FUNCTION public.eod_entry_check()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_owner uuid; v_owner_hcp text; v_cover_hcp text; v_ids text[]; v_owner_lead boolean; v_lead_on_job boolean;
  v_date date; v_other text;
begin
  if new.outcome <> 'covered' then new.covered_by := null; return new; end if;
  -- Nothing about the cover changed (for example the send function saving its result): nothing to check again.
  if tg_op = 'UPDATE' and old.outcome = 'covered' and old.covered_by = new.covered_by then return new; end if;
  select r.user_id into v_owner from public.eod_reports r where r.id = new.report_id;
  select hcp_employee_id, lead_tech into v_owner_hcp, v_owner_lead from public.profiles where id = v_owner;
  select hcp_employee_id into v_cover_hcp from public.profiles where id = new.covered_by;
  select tech_hcp_ids into v_ids from public.jobs where id = new.job_id;
  if new.covered_by = v_owner or v_cover_hcp is null or v_ids is null or not (v_cover_hcp = any(v_ids)) then
    raise exception 'Covered by must be another technician on this job.';
  end if;
  -- On a job with a lead tech, the lead writes the report and cannot mark it covered by someone else.
  select exists (select 1 from public.profiles p where p.lead_tech and p.hcp_employee_id = any(v_ids)) into v_lead_on_job;
  if v_lead_on_job and coalesce(v_owner_lead, false) then
    raise exception 'You are the lead tech on this job, so your report covers it. Pick what happened instead.';
  end if;
  -- Somebody has to write the note. So the person named may not be covered on this job themselves, and a person others
  -- are counting on may not pass it on. One at a time per job and day, so two people pressing at once are both checked.
  select work_date into v_date from public.eod_reports where id = new.report_id;
  perform pg_advisory_xact_lock(hashtextextended('eod-cover:' || new.job_id::text || ':' || v_date::text, 0));
  select coalesce(nullif(p.display_name,''), 'The other technician') into v_other
    from public.eod_job_entries e join public.eod_reports r on r.id = e.report_id join public.profiles p on p.id = r.user_id
   where e.job_id = new.job_id and r.work_date = v_date and e.outcome = 'covered' and e.id <> new.id
     and (r.user_id = new.covered_by or e.covered_by = v_owner) limit 1;
  if v_other is not null then
    raise exception '% already marked this job covered by someone else. Pick what happened, so one of you writes it up.', v_other;
  end if;
  return new;
end $function$;

-- A job covered by someone else needs no note of its own, also if it is updated later.
update public.eod_job_entries e set hcp_note_status = 'not_needed'
  from public.eod_reports r where r.id = e.report_id and r.status = 'sent' and e.outcome = 'covered' and e.hcp_note_status = 'not_sent';

-- Saving an update and showing it on the job line is one step, so a crash cannot leave them saying different things.
create function public.eod_update_applies() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  update public.eod_job_entries set outcome = new.outcome, paid = new.paid, close_out = new.close_out, covered_by = null where id = new.entry_id;
  return null;
end $$;
revoke execute on function public.eod_update_applies() from public, anon, authenticated;
create trigger eod_job_updates_apply after insert on public.eod_job_updates for each row execute function public.eod_update_applies();

-- ---------- 6. Mail collector ----------
-- One run at a time. A run takes this row by moving its time forward; a run that died is overtaken after ten minutes.
insert into public.collector_config (key, value, updated_at) values ('run_lease', '', 'epoch') on conflict (key) do nothing;

-- ---------- 7. Job visits ----------
-- Swaps the visits of the named jobs in one step. p_read_at is when the caller read them from Housecall Pro: a job that
-- already has visits from a later read is left alone.
create function public.replace_job_visits(p_jobs uuid[], p_visits jsonb, p_read_at timestamptz) returns integer language plpgsql set search_path to 'public' as $$
declare v_ids uuid[]; n integer;
begin
  perform 1 from public.jobs where id = any(p_jobs) order by id for update;
  select array_agg(j.id) into v_ids from public.jobs j
   where j.id = any(p_jobs) and not exists (select 1 from public.job_visits v where v.job_id = j.id and v.synced_at > p_read_at);
  if v_ids is null then return 0; end if;
  delete from public.job_visits where job_id = any(v_ids);
  insert into public.job_visits (id, job_id, start_at, end_at, arrival_window, tech_hcp_ids, tech_names, synced_at)
    select x.id, x.job_id, x.start_at, x.end_at, x.arrival_window, coalesce(x.tech_hcp_ids, '{}'), coalesce(x.tech_names, '{}'), p_read_at
      from jsonb_to_recordset(p_visits) as x(id text, job_id uuid, start_at timestamptz, end_at timestamptz, arrival_window integer, tech_hcp_ids text[], tech_names text[])
     where x.job_id = any(v_ids)
  on conflict (id) do update set job_id = excluded.job_id, start_at = excluded.start_at, end_at = excluded.end_at, arrival_window = excluded.arrival_window,
    tech_hcp_ids = excluded.tech_hcp_ids, tech_names = excluded.tech_names, synced_at = excluded.synced_at;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.replace_job_visits(uuid[], jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.replace_job_visits(uuid[], jsonb, timestamptz) to service_role;

-- ---------- 8. Housecall Pro jobs ----------
-- One row per request to make a job. "key" is a fingerprint of the request; no customer details are kept.
create table public.hcp_job_requests (
  key text primary key,
  state text not null default 'asking' check (state in ('asking','made','unknown')),
  hcp_job_id text,
  asked_at timestamptz not null default now(),
  constraint hcp_job_requests_made_has_job check ((state = 'made') = (hcp_job_id is not null))
);
alter table public.hcp_job_requests enable row level security;       -- no rules: only the service key can read or write it
revoke all on public.hcp_job_requests from anon, authenticated;
grant all on public.hcp_job_requests to service_role;
