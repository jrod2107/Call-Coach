-- Job statuses: one status per job, from booked to paid, with a reason when a job is waiting on something.
--
-- The Hub works the status out from what it already has (visits, End of day reports, parts, Housecall Pro), so
-- nobody types it twice. The office adds what only a person knows: why a job waits, and that a customer confirmed.
--
--   follow_up    Follow up with customer      (End of day: quote given; or set by the office)
--   waiting      Booked, waiting to schedule  (a job with no visit yet)
--   scheduled    Scheduled                    (a visit is on the Housecall Pro calendar; never set by hand)
--   confirmed    Confirmed appointment        (that visit has been confirmed)
--   in_progress  In progress                  (the technician has started today)
--   reschedule   Needs a reschedule           (End of day: needs a part, return visit, no one home; or the office)
--   done_unpaid  Work done, not paid
--   paid         Paid and closed
--   cancelled    Cancelled                    (in Housecall Pro)
--   lost         Cancelled / lost             (set by the office, with a note why)
--   no_update    No update                    (the visit has passed and nobody said what happened)
-- Before a job exists, work orders are "Need to book" and saved calls are "Follow up with customer" on To book.
--
-- Rules: a booked visit always wins. What the office sets stands until something newer happens: a visit, an End of
-- day report, or the job being finished. A confirmation belongs to one visit time, so a moved visit must be
-- confirmed again. Nothing is written back to Housecall Pro.
--
-- Security: job_status_marks and visit_confirmations are office only, with the 6-digit code. Reasons are read by the
-- office and changed by managers and admins. No one signed in can delete from any of them. job_statuses() returns
-- only jobs the person may already see (can_see_job); notes, names and money only go to the office.

-- ---------- 1. The reasons ----------
create table public.job_status_reasons (
  id              uuid primary key default gen_random_uuid(),
  status          text not null check (status in ('follow_up','waiting','reschedule')),
  key             text unique,                 -- set on the reasons the Hub picks by itself; those cannot be turned off
  label           text not null check (length(btrim(label)) between 2 and 60),
  active          boolean not null default true,
  sort            integer not null default 100,
  updated_at      timestamptz not null default now(),
  updated_by_name text,
  constraint job_status_reasons_built_in check (key is null or active),
  unique (status, id)
);
create unique index job_status_reasons_label on public.job_status_reasons (status, lower(btrim(label)));

insert into public.job_status_reasons (status, key, label, sort) values
  ('follow_up',  null,  'Needs a follow up', 10),
  ('follow_up',  null,        'No answer yet', 20),
  ('follow_up',  'quote',            'Deciding on a quote', 30),
  ('waiting',    null,         'Waiting on the customer', 10),
  ('waiting',    'part',             'Waiting for a part', 20),
  ('waiting',    null,         'Waiting on approval', 30),
  ('waiting',    'prepayment',       'Waiting on prepayment', 40),
  ('waiting',    'callback_review',  'Callback, needs review', 50),
  ('reschedule', 'part_install',     'Part installation', 10),
  ('reschedule', 'follow_up_visit',  'Follow-up visit', 20),
  ('reschedule', null,         'Callback', 30),
  ('reschedule', 'no_one_home',      'No one was home', 40),
  ('reschedule', null,   'Customer asked to move it', 50);

-- ---------- 2. What the office set on a job ----------
create table public.job_status_marks (
  job_id       uuid primary key references public.jobs(id) on delete cascade,
  status       text not null check (status in ('follow_up','waiting','reschedule','lost','cleared')),
  reason_id    uuid,
  note         text check (note is null or length(note) <= 300),
  status_since timestamptz not null default now(),
  set_by       uuid references auth.users(id) on delete set null,
  set_by_name  text,
  set_at       timestamptz not null default now(),
  -- a reason has to belong to the status it is used with
  foreign key (status, reason_id) references public.job_status_reasons (status, id),
  constraint job_status_marks_reason check ((status in ('follow_up','waiting','reschedule')) = (reason_id is not null)),
  constraint job_status_marks_lost_why check (status <> 'lost' or length(btrim(coalesce(note,''))) > 0)
);

-- ---------- 3. Has the customer confirmed this visit? ----------
create table public.visit_confirmations (
  job_id      uuid not null references public.jobs(id) on delete cascade,
  start_at    timestamptz not null,            -- the visit's start time. A moved visit has no row, so it asks again.
  answer      text not null check (answer in ('confirmed','asked_to_move','needs_look','cleared')),
  source      text not null default 'office' check (source in ('office','text')),   -- 'text' is for a later step
  set_by      uuid references auth.users(id) on delete set null,
  set_by_name text,
  set_at      timestamptz not null default now(),
  primary key (job_id, start_at)
);

-- Who and when come from the database, not the page.
create or replace function public.job_status_stamp() returns trigger
 language plpgsql set search_path to 'public'
as $$
declare who text;
begin
  if auth.uid() is not null then
    select coalesce(nullif(display_name,''), email) into who from public.profiles where id = auth.uid();
  end if;
  if tg_table_name = 'job_status_reasons' then
    new.updated_at := now(); new.updated_by_name := coalesce(who, new.updated_by_name);
    return new;
  end if;
  new.set_at := now();
  if auth.uid() is not null then new.set_by := auth.uid(); new.set_by_name := who; end if;
  if tg_table_name = 'job_status_marks' then
    if tg_op = 'UPDATE' then new.job_id := old.job_id; end if;
    -- a new reason on the same status does not restart the days waiting
    if tg_op = 'UPDATE' and new.status = old.status then new.status_since := old.status_since; else new.status_since := now(); end if;
  else
    if tg_op = 'UPDATE' then new.job_id := old.job_id; new.start_at := old.start_at; end if;
    if auth.uid() is not null then new.source := 'office'; end if;
  end if;
  return new;
end $$;
revoke execute on function public.job_status_stamp() from public, anon, authenticated;
create trigger job_status_reasons_stamp before insert or update on public.job_status_reasons for each row execute function public.job_status_stamp();
create trigger job_status_marks_stamp before insert or update on public.job_status_marks for each row execute function public.job_status_stamp();
create trigger visit_confirmations_stamp before insert or update on public.visit_confirmations for each row execute function public.job_status_stamp();

-- ---------- 4. Who may do what ----------
alter table public.job_status_reasons enable row level security;
alter table public.job_status_marks enable row level security;
alter table public.visit_confirmations enable row level security;
revoke all on public.job_status_reasons, public.job_status_marks, public.visit_confirmations from anon, authenticated;
grant select on public.job_status_reasons, public.job_status_marks, public.visit_confirmations to authenticated;
grant insert (status, label, sort), update (label, active, sort) on public.job_status_reasons to authenticated;
-- job_id and start_at are in the update grant only so the page can save with one "insert or update" call; the
-- trigger keeps them unchanged.
grant insert (job_id, status, reason_id, note), update (job_id, status, reason_id, note) on public.job_status_marks to authenticated;
grant insert (job_id, start_at, answer), update (job_id, start_at, answer) on public.visit_confirmations to authenticated;
grant all on public.job_status_reasons, public.job_status_marks, public.visit_confirmations to service_role;

create policy "job_status_reasons: office reads" on public.job_status_reasons for select to authenticated using (public.has_role('csr','admin'));
create policy "job_status_reasons: managers add" on public.job_status_reasons for insert to authenticated with check (public.is_manager());
create policy "job_status_reasons: managers change" on public.job_status_reasons for update to authenticated using (public.is_manager()) with check (public.is_manager());

create policy "job_status_marks: two-step code required" on public.job_status_marks as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "job_status_marks: office reads" on public.job_status_marks for select to authenticated using (public.has_role('csr','admin'));
create policy "job_status_marks: office adds" on public.job_status_marks for insert to authenticated with check (public.has_role('csr','admin'));
create policy "job_status_marks: office changes" on public.job_status_marks for update to authenticated
  using (public.has_role('csr','admin')) with check (public.has_role('csr','admin'));

create policy "visit_confirmations: two-step code required" on public.visit_confirmations as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "visit_confirmations: office reads" on public.visit_confirmations for select to authenticated using (public.has_role('csr','admin'));
create policy "visit_confirmations: office adds" on public.visit_confirmations for insert to authenticated with check (public.has_role('csr','admin'));
create policy "visit_confirmations: office changes" on public.visit_confirmations for update to authenticated
  using (public.has_role('csr','admin')) with check (public.has_role('csr','admin'));

-- ---------- 5. The status of each job ----------
-- job_statuses(ids)  the status of those jobs, leaving out any the person may not see.
-- job_statuses()     office only: every job that needs the office (follow up, waiting, needs a reschedule, or a report
--                    that said "other"), plus visits from today to 4 days ahead so they can be confirmed.
create or replace function public.job_statuses(p_jobs uuid[] default null)
returns table (job_id uuid, job_number text, customer_name text, city text, description text, tech_names text[],
  status text, reason_id uuid, reason text, note text, source text, since timestamptz, set_by_name text,
  next_visit timestamptz, next_window integer, last_visit timestamptz, visit_answer text, answer_by text,
  parts_total integer, parts_here integer, parts_ready boolean, parts_eta date, possible_callback boolean, balance_cents integer)
 language sql stable security definer set search_path to 'public'
as $$
with me as (
  select public.is_aal2() and public.has_role('csr','admin') as office, (now() at time zone 'America/Chicago')::date as today
), j as (
  select x.*, case when x.work_status like 'complete%' then coalesce(x.completed_at, x.scheduled_end, x.scheduled_start, x.hcp_created_at) end as done_at
    from public.jobs x, me
   where x.deleted_at is null
     and case when p_jobs is null then me.office else x.id = any(p_jobs) and (me.office or public.can_see_job(x)) end
), v as (
  select v.job_id, v.start_at, v.arrival_window, (v.start_at at time zone 'America/Chicago')::date as day
    from public.job_visits v join j on j.id = v.job_id
  union all                                    -- older jobs copied before visits were kept one by one
  select j.id, j.scheduled_start, j.arrival_window, (j.scheduled_start at time zone 'America/Chicago')::date
    from j where j.scheduled_start is not null and not exists (select 1 from public.job_visits v where v.job_id = j.id)
), ev as (                                     -- the latest End of day answer that was sent
  select distinct on (e.job_id) e.job_id, coalesce(u.outcome, e.outcome) as outcome, coalesce(u.paid, e.paid) as paid,
         r.work_date, coalesce(u.created_at, r.sent_at) as at
    from public.eod_job_entries e
    join j on j.id = e.job_id
    join public.eod_reports r on r.id = e.report_id and r.status = 'sent'
    left join lateral (select x.outcome, x.paid, x.created_at from public.eod_job_updates x where x.entry_id = e.id order by x.created_at desc limit 1) u on true
   where e.outcome <> 'covered'
   order by e.job_id, r.work_date desc, coalesce(u.created_at, r.sent_at) desc
), p as (                                      -- parts still open on the job
  select j.id as job_id, count(*)::int as total, (count(*) filter (where x.status = 'received'))::int as here,
         bool_or(x.job_rule = 'any') as any_rule, max(x.created_at) as asked_at,
         min(x.eta) filter (where x.status <> 'received') as eta
    from j join public.parts x on x.hcp_job_id = j.hcp_job_id or btrim(x.job_number) = j.job_number
   where x.status in ('need_to_order','ordered','backordered','shipped','ready_for_pickup','received')
   group by j.id
), f as (                                      -- the facts for each job, side by side
  select j.*, me.office, me.today,
         ev.outcome, ev.paid as ev_paid, ev.at as ev_at, ev.work_date,
         n.start_at as next_at, n.day as next_day, n.arrival_window as next_win, l.start_at as last_at, l.day as last_day,
         coalesce(p.total,0) as p_total, coalesce(p.here,0) as p_here, p.eta as p_eta, p.asked_at,
         coalesce(p.here = p.total or (p.any_rule and p.here > 0), false) as p_ready,
         -- an answer about an earlier visit says nothing about a later one
         ev.job_id is not null and (l.day is null or l.day <= ev.work_date) as ev_ok
    from j cross join me
    left join ev on ev.job_id = j.id
    left join p on p.job_id = j.id
    left join lateral (select v.start_at, v.day, v.arrival_window from v
       where v.job_id = j.id and v.day >= me.today
         and (ev.job_id is null or v.day > ev.work_date or v.start_at > ev.at)
         and (j.done_at is null or v.start_at > j.done_at)
       order by v.start_at limit 1) n on true
    left join lateral (select v.start_at, v.day from v where v.job_id = j.id and (v.day < me.today or v.start_at <= now())
       order by v.start_at desc limit 1) l on true
), d as (                                      -- what the Hub can tell by itself
  select f.*, c.answer, c.set_by_name as answer_who,
    case
      when f.canceled_at is not null or f.work_status like '%cancel%' then 'cancelled'
      when f.next_at is not null then case
        when f.next_day = f.today and f.work_status = 'in progress'
             and (greatest(f.on_my_way_at, f.started_at) at time zone 'America/Chicago')::date = f.today then 'in_progress'
        when c.answer = 'confirmed' then 'confirmed' else 'scheduled' end
      when f.ev_ok and f.outcome in ('needs_part','return_visit','no_one_home') and not coalesce(f.done_at > f.ev_at and (f.done_at at time zone 'America/Chicago')::date > f.work_date, false) then 'reschedule'
      when f.ev_ok and f.outcome = 'quote_given' and not coalesce(f.done_at > f.ev_at and (f.done_at at time zone 'America/Chicago')::date > f.work_date, false) then 'follow_up'
      when f.ev_ok and f.outcome in ('fixed','declined') then 'done'
      when f.p_total > 0 and (f.asked_at at time zone 'America/Chicago')::date >= f.last_day
           and not coalesce((f.done_at at time zone 'America/Chicago')::date > (f.asked_at at time zone 'America/Chicago')::date, false) then 'reschedule'
      when f.done_at is not null then 'done'
      when f.last_at is null then 'waiting'
      else 'no_update' end as auto
    from f left join public.visit_confirmations c on c.job_id = f.id and c.start_at = f.next_at
), s as (                                      -- then what the office set, when nothing newer has happened
  select d.*, m.status as m_status, m.reason_id as m_reason, m.note as m_note, m.set_by_name as m_who, m.status_since as m_since,
    case when d.auto = 'reschedule' then case when d.ev_ok and d.outcome = 'return_visit' then 'follow_up_visit' when d.ev_ok and d.outcome = 'no_one_home' then 'no_one_home' else 'part_install' end
         when d.auto = 'follow_up' then 'quote'
         when d.auto = 'waiting' then case
           when exists (select 1 from unnest(d.tags) t where t ilike 'callback review%') then 'callback_review'
           when exists (select 1 from unnest(d.tags) t where t ilike 'awaiting prepayment%') then 'prepayment'
           when d.p_total > 0 then 'part' end end as auto_key,
    case when d.auto = 'waiting' then d.hcp_created_at
         when d.auto in ('reschedule','follow_up') and d.ev_ok and d.outcome in ('needs_part','return_visit','no_one_home','quote_given') then d.ev_at
         when d.auto = 'reschedule' then d.asked_at
         when d.auto = 'done' then coalesce(d.done_at, d.ev_at)
         when d.auto = 'cancelled' then d.canceled_at
         when d.auto = 'no_update' then d.last_at end as auto_since
    from d left join public.job_status_marks m on m.job_id = d.id and m.status <> 'cleared'
      and d.auto not in ('cancelled','scheduled','confirmed','in_progress')
      and m.set_at > coalesce(greatest(d.ev_at, d.last_at, d.done_at), '-infinity')
), r as (
  select s.*,
    case when s.m_status is not null then s.m_status
         when s.auto = 'done' then case when s.balance_cents > 0 or (s.ev_ok and s.ev_paid = 'no' and coalesce(s.total_cents,0) = 0) then 'done_unpaid' else 'paid' end
         else s.auto end as final
    from s
)
select r.id, r.job_number, r.customer_name, r.city, r.description, r.tech_names,
  r.final, w.id, w.label,
  case when r.office then r.m_note end,
  case when r.m_status is not null then 'office' when r.auto in ('reschedule','follow_up') and r.auto_since = r.ev_at then 'report'
       when r.auto = 'reschedule' then 'parts' else 'hub' end,
  case when r.m_status is null or r.m_status = r.auto then r.auto_since else greatest(r.m_since, r.last_at) end,
  case when r.office then r.m_who end,
  r.next_at, r.next_win, r.last_at,
  case when r.answer <> 'cleared' then r.answer end, case when r.office and r.answer <> 'cleared' then r.answer_who end,
  r.p_total, r.p_here, r.p_ready, r.p_eta,
  exists (select 1 from unnest(r.tags) t where t ilike 'possible callback%'),
  case when r.office then r.balance_cents end
from r
left join public.job_status_reasons w on case when r.m_status is not null then w.id = r.m_reason else w.key = r.auto_key end
where p_jobs is not null
   or r.final in ('follow_up','waiting','reschedule')
   or (r.final in ('scheduled','confirmed','in_progress') and r.next_day <= r.today + 4)
   or (r.final = 'no_update' and r.ev_ok);
$$;
revoke execute on function public.job_statuses(uuid[]) from public, anon;
grant execute on function public.job_statuses(uuid[]) to authenticated, service_role;
