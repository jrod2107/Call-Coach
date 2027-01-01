-- How each visit ended, why we went, and the daily count.
--
-- Two facts about every visit, kept apart:
--   how it ended   the technician's End of day answer. It can now be tapped on Home before leaving, and counts as soon
--                  as it is saved, also while the report is a draft. New answer 'diagnosed' (Diagnostic only).
--   why we went    worked out from how the last visit ended. A person changes it only when it is wrong.
--
--   first          First visit
--   part_install   Part install: the last visit ended "Needs a part"
--   callback       Callback: same appliance and same problem within 90 days of our repair. Only an admin confirms one;
--                  until then it is "possible" and is not in the callback count.
--   install        New appliance install: booked as one (tag Install, or the word in the job's description)
--   other_return   Any other return trip
--
-- A visit here is one job on one day (Central time), like an End of day answer, so two technicians on one job count once.
-- An answer also keeps its day when Housecall Pro later moves the visit, which takes the old time off the calendar.
--
-- Security: visit_facts holds only corrections, no customer details. Nobody signed in writes to it directly: the three
-- functions below check who is asking. visit_results() gives the office everything and a technician only the jobs they
-- may already see. daily_visit_counts() is office only. All of it needs the 6-digit code.

-- ---------- 1. The new answer ----------
alter table public.eod_job_entries drop constraint eod_job_entries_outcome_check;
alter table public.eod_job_entries add constraint eod_job_entries_outcome_check check (outcome in
  ('fixed','needs_part','return_visit','diagnosed','quote_given','no_one_home','declined','other','covered'));
alter table public.eod_job_updates drop constraint eod_job_updates_outcome_check;
alter table public.eod_job_updates add constraint eod_job_updates_outcome_check check (outcome in
  ('fixed','needs_part','return_visit','diagnosed','quote_given','no_one_home','declined','other'));

-- ---------- 2. What a person corrected ----------
create table public.visit_facts (
  job_id          uuid not null references public.jobs(id) on delete cascade,
  work_date       date not null,
  why             text check (why in ('first','part_install','callback','install','other_return')),   -- empty: the Hub works it out
  callback_answer text check (callback_answer in ('yes','no')),                                       -- admins only
  office_outcome  text check (office_outcome in ('fixed','needs_part','return_visit','diagnosed','quote_given','no_one_home','declined','other')),
  set_by          uuid references auth.users(id) on delete set null,
  set_by_name     text,
  set_at          timestamptz not null default now(),
  primary key (job_id, work_date)
);
alter table public.visit_facts enable row level security;
revoke all on public.visit_facts from anon, authenticated;
grant select on public.visit_facts to authenticated;
grant all on public.visit_facts to service_role;
create policy "visit_facts: two-step code required" on public.visit_facts as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "visit_facts: office reads" on public.visit_facts for select to authenticated using (public.has_role('csr','admin'));

-- ---------- 3. One row per job per day ----------
create or replace function public.visit_results(p_from date, p_to date default null)
returns table (work_date date, job_id uuid, job_number text, customer_name text, city text, description text, tech_names text[],
  start_at timestamptz, due boolean, why text, callback text, outcome text, answered_by text)
 language sql stable security definer set search_path to 'public'
as $$
with me as (
  select public.is_aal2() as code, public.has_role('csr','admin') as office
), span as (
  select p_from as a, least(coalesce(p_to, p_from), p_from + 62) as b
), vis as (                                    -- the calendar
  select v.job_id, (v.start_at at time zone 'America/Chicago')::date as day, min(v.start_at) as start_at,
         array_agg(distinct t.name) filter (where t.name is not null) as names
    from public.job_visits v left join lateral unnest(v.tech_names) as t(name) on true
   group by 1, 2
), ans as (                                    -- one answer per job and day: the lead tech's first, then a sent one, then the newest
  select distinct on (e.job_id, r.work_date) e.job_id, r.work_date as day, e.outcome, r.user_name as who
    from public.eod_job_entries e
    join public.eod_reports r on r.id = e.report_id
    left join public.profiles p on p.id = r.user_id
   where e.outcome <> 'covered'
   order by e.job_id, r.work_date, coalesce(p.lead_tech, false) desc, (r.status = 'sent') desc, e.updated_at desc
), done as (                                   -- the office's answer stands only where no technician gave one
  select coalesce(a.job_id, f.job_id) as job_id, coalesce(a.day, f.work_date) as day, coalesce(a.outcome, f.office_outcome) as outcome,
         case when a.job_id is not null then a.who else f.set_by_name end as who
    from ans a full join (select * from public.visit_facts where office_outcome is not null) f on f.job_id = a.job_id and f.work_date = a.day
), d as (
  select j.*, x.day, v.start_at, coalesce(v.names, j.tech_names) as names, done.outcome as ended, done.who
    from (select vis.job_id, vis.day from vis, span where vis.day between span.a and span.b
          union select done.job_id, done.day from done, span where done.day between span.a and span.b) x
    join public.jobs j on j.id = x.job_id
    cross join me
    left join vis v on v.job_id = x.job_id and v.day = x.day
    left join done on done.job_id = x.job_id and done.day = x.day
   where me.code and (me.office or public.can_see_job(j))
     and (done.outcome is not null or (j.deleted_at is null and j.canceled_at is null and coalesce(j.work_status,'') not like '%cancel%'))
), h as (                                      -- what happened before this day
  select d.*, prev.outcome as prev_outcome, prev.day as prev_day, sib.outcome as sib_outcome,
         exists (select 1 from vis v where v.job_id = d.id and v.day < d.day
                   and not exists (select 1 from done x where x.job_id = d.id and x.day = v.day)) as was_there,
         exists (select 1 from public.parts p where (p.hcp_job_id = d.hcp_job_id or btrim(p.job_number) = d.job_number)
                   and p.status not in ('cancelled','returned','return_pending','credited')
                   and (p.created_at at time zone 'America/Chicago')::date < d.day) as has_part,
         exists (select 1 from unnest(d.tags) t where t ilike 'possible callback%' or t ilike 'callback review%') as tagged,
         exists (select 1 from unnest(d.tags) t where t ilike 'install') or coalesce(d.description,'') ~* '\minstall(ation)?\M' as is_install
    from d
    left join lateral (select x.outcome, x.day from done x where x.job_id = d.id and x.day < d.day and x.outcome <> 'no_one_home'
       order by x.day desc limit 1) prev on true
    -- a return trip is sometimes booked as a new job ending in -2 or -3
    left join lateral (select x.outcome from public.jobs s join done x on x.job_id = s.id
       where d.job_number ~ '-[0-9]+$' and s.id <> d.id and s.customer_hcp_id = d.customer_hcp_id
         and split_part(s.job_number, '-', 1) = split_part(d.job_number, '-', 1)
         and x.day < d.day and not exists (select 1 from vis v where v.job_id = s.id and v.day > x.day)
       order by x.day desc limit 1) sib on true
), g as (
  select h.*, case
      when h.prev_outcome = 'needs_part' then 'part_install'
      when h.prev_outcome = 'fixed' and h.day - h.prev_day <= 90 then 'callback'
      when h.prev_outcome in ('quote_given','declined','diagnosed') and h.has_part then 'part_install'
      when h.prev_outcome is not null then 'other_return'
      when h.was_there then case when h.has_part then 'part_install' else 'other_return' end
      when h.tagged then 'callback'
      when h.is_install then 'install'
      when h.sib_outcome = 'needs_part' then 'part_install'
      when h.sib_outcome = 'return_visit' then 'other_return'
      else 'first' end as auto,
    case when h.prev_outcome is not null then 'other_return' when h.is_install then 'install' else 'first' end as plain
    from h
), k as (
  select g.*, f.why as set_why, coalesce(f.why, g.auto) as w,
    coalesce(f.callback_answer, case when g.prev_outcome is null then
      (select x.callback_answer from public.visit_facts x where x.job_id = g.id and x.work_date < g.day and x.callback_answer is not null
        order by x.work_date desc limit 1) end, 'possible') as cb
    from g left join public.visit_facts f on f.job_id = g.id and f.work_date = g.day
)
select k.day, k.id, k.job_number, k.customer_name, k.city, k.description, k.names, k.start_at,
  k.ended is not null or k.day < (now() at time zone 'America/Chicago')::date or k.start_at <= now(),
  case when k.w <> 'callback' or k.cb <> 'no' then k.w when k.auto <> 'callback' then k.auto else k.plain end,
  case when k.w = 'callback' then k.cb end,
  k.ended, k.who
from k order by k.day, k.start_at nulls last, k.job_number;
$$;
revoke execute on function public.visit_results(date, date) from public, anon;
grant execute on function public.visit_results(date, date) to authenticated, service_role;

-- ---------- 4. The daily count ----------
-- Every number comes from visits that have an answer, so "answered" beside "visits" says how complete the day is.
create or replace function public.daily_visit_counts(p_from date, p_to date default null)
returns table (work_date date, visits integer, answered integer, finished integer, part_installs integer, callbacks integer,
  callbacks_to_confirm integer, first_needs_trip integer, diagnostic_only integer, no_one_home integer, other_answers integer)
 language sql stable security definer set search_path to 'public'
as $$
  select r.work_date, count(*)::int, count(r.outcome)::int,
    (count(*) filter (where r.outcome = 'fixed'))::int,
    (count(*) filter (where r.why = 'part_install' and r.outcome <> 'no_one_home'))::int,
    (count(*) filter (where r.callback = 'yes' and r.outcome <> 'no_one_home'))::int,
    (count(*) filter (where r.callback = 'possible' and r.outcome <> 'no_one_home'))::int,
    (count(*) filter (where r.why = 'first' and r.outcome in ('needs_part','return_visit')))::int,
    (count(*) filter (where r.outcome in ('diagnosed','quote_given','declined')))::int,
    (count(*) filter (where r.outcome = 'no_one_home'))::int,
    (count(*) filter (where r.outcome = 'other'))::int
    from public.visit_results(p_from, p_to) r
   where public.has_role('csr','admin')
   group by r.work_date order by r.work_date;
$$;
revoke execute on function public.daily_visit_counts(date, date) from public, anon;
grant execute on function public.daily_visit_counts(date, date) to authenticated, service_role;

-- ---------- 5. Corrections ----------
-- Saves one fact and stamps who did it. Internal: only the three functions below call it.
create or replace function public.visit_fact_save(p_job uuid, p_date date, p_col text, p_value text) returns void
 language plpgsql security definer set search_path to 'public'
as $$
declare who text;
begin
  select coalesce(nullif(display_name,''), email) into who from public.profiles where id = auth.uid();
  execute format('insert into public.visit_facts (job_id, work_date, %1$I, set_by, set_by_name) values ($1,$2,$3,$4,$5)
    on conflict (job_id, work_date) do update set %1$I = excluded.%1$I, set_by = excluded.set_by, set_by_name = excluded.set_by_name, set_at = now()', p_col)
    using p_job, p_date, p_value, auth.uid(), who;
end $$;
revoke execute on function public.visit_fact_save(uuid, date, text, text) from public, anon, authenticated;

-- Why we went: the office on any visit, a technician on a visit of their own. Empty puts back what the Hub worked out.
-- Once a visit may be a callback, only an admin takes that off it.
create or replace function public.set_visit_why(p_job uuid, p_date date, p_why text) returns void
 language plpgsql security definer set search_path to 'public'
as $$
declare r record; office boolean := public.has_role('csr','admin');
begin
  select * into r from public.visit_results(p_date) x where x.job_id = p_job;      -- checks the code and who may see the job
  if not found or not (office or (public.has_role('tech') and (
       exists (select 1 from public.profiles p join public.job_visits v on p.hcp_employee_id = any(v.tech_hcp_ids)
                where p.id = auth.uid() and v.job_id = p_job and (v.start_at at time zone 'America/Chicago')::date = p_date)
    or exists (select 1 from public.eod_job_entries e join public.eod_reports x on x.id = e.report_id
                where x.user_id = auth.uid() and x.work_date = p_date and e.job_id = p_job)))) then
    raise exception 'You can only change your own visits.';
  end if;
  if r.callback in ('possible','yes') and not public.is_admin() then raise exception 'This may be a callback, so only an admin can change it.'; end if;
  perform public.visit_fact_save(p_job, p_date, 'why', p_why);
end $$;

-- Is it a callback? Admins only.
create or replace function public.confirm_callback(p_job uuid, p_date date, p_yes boolean) returns void
 language plpgsql security definer set search_path to 'public'
as $$
begin
  if not (public.is_aal2() and public.is_admin()) then raise exception 'Only an admin can confirm a callback.'; end if;
  if p_yes is null or not exists (select 1 from public.visit_results(p_date) x where x.job_id = p_job and x.callback is not null) then
    raise exception 'That visit is not marked as a possible callback.';
  end if;
  perform public.visit_fact_save(p_job, p_date, 'callback_answer', case when p_yes then 'yes' else 'no' end);
end $$;

-- How a visit ended, filled in by the office after asking. Only where no technician has answered.
create or replace function public.set_visit_outcome(p_job uuid, p_date date, p_outcome text) returns void
 language plpgsql security definer set search_path to 'public'
as $$
begin
  if not (public.is_aal2() and public.has_role('csr','admin')) then raise exception 'Only the office can fill this in.'; end if;
  if not exists (select 1 from public.visit_results(p_date) x where x.job_id = p_job and x.due) then raise exception 'There was no visit to that job on that day.'; end if;
  if exists (select 1 from public.eod_job_entries e join public.eod_reports r on r.id = e.report_id
              where e.job_id = p_job and r.work_date = p_date and e.outcome <> 'covered') then
    raise exception 'The technician has already answered this one.';
  end if;
  perform public.visit_fact_save(p_job, p_date, 'office_outcome', p_outcome);
end $$;
revoke execute on function public.set_visit_why(uuid, date, text), public.confirm_callback(uuid, date, boolean), public.set_visit_outcome(uuid, date, text) from public, anon;
grant execute on function public.set_visit_why(uuid, date, text), public.confirm_callback(uuid, date, boolean), public.set_visit_outcome(uuid, date, text) to authenticated, service_role;

-- ---------- 6. Job statuses: "Diagnostic only" closes the visit, like "Customer declined" ----------
-- The same function as in 20261229000000_job_statuses.sql with one answer added.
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
      when f.ev_ok and f.outcome in ('fixed','diagnosed','declined') then 'done'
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
