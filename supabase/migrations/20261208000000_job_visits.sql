-- Job visits: every visit (Housecall Pro "appointment") of every job, not only the first one.
--
-- Why: Housecall Pro gives a job one schedule that runs from its FIRST visit to the end of its LAST visit. The
-- jobs table only kept that first start time, so return visits (part arrived, second trip) never showed on the
-- Schedule, on Tech Home or in the End of day report. On 2026-12-07 two of six visits were missing that way.
--
-- What it holds: one row per visit. A job with one visit gets one row, made from the job's own schedule
-- (id 'job:<hcp job id>'). A job whose schedule spans more than 8 hours has its visits read one by one from
-- Housecall Pro (id = the appointment id). Filled by the jobs-sync function, like jobs. Nothing writes back.
--
-- Security: same rule as jobs. A visit is readable only by someone who may see its job (can_see_job), which
-- needs the 6-digit code. No signed-in user can write. A regular technician can now also see a job when one of
-- its visits, with them on it, falls in their window (2 days back to 5 days ahead), so a return visit on an old
-- job reaches the technician doing it.

create table public.job_visits (
  id text primary key,
  job_id uuid not null references public.jobs(id) on delete cascade,
  start_at timestamptz not null,
  end_at timestamptz,
  arrival_window integer,
  tech_hcp_ids text[] not null default '{}',
  tech_names text[] not null default '{}',
  synced_at timestamptz not null default now()
);
create index job_visits_start_idx on public.job_visits (start_at);
create index job_visits_job_idx on public.job_visits (job_id);

alter table public.job_visits enable row level security;
revoke all on public.job_visits from anon;
revoke insert, update, delete, truncate on public.job_visits from authenticated;

create or replace function public.can_see_job(j public.jobs) returns boolean
 language sql stable security definer set search_path to 'public'
as $$
  select public.is_aal2() and exists (
    select 1 from public.profiles p where p.id = auth.uid() and (
      p.role in ('csr','admin')
      or (p.role = 'tech' and p.senior)
      or (p.role = 'tech' and p.hcp_employee_id is not null and (
            (p.hcp_employee_id = any(j.tech_hcp_ids)
              and j.scheduled_start >= now() - interval '2 days' and j.scheduled_start < now() + interval '5 days')
         or exists (select 1 from public.job_visits v
                     where v.job_id = j.id and p.hcp_employee_id = any(v.tech_hcp_ids)
                       and v.start_at >= now() - interval '2 days' and v.start_at < now() + interval '5 days')))));
$$;

create policy "job_visits: read when the job may be seen" on public.job_visits for select to authenticated
  using (exists (select 1 from public.jobs j where j.id = job_visits.job_id and public.can_see_job(j)));

-- One row per visit with the job's details, shaped like the jobs table so pages can read it the same way:
-- scheduled_start / scheduled_end / arrival_window / tech names are the VISIT's. Runs with the reader's own
-- rights (security_invoker), so the rules on jobs and job_visits both apply.
create view public.job_visit_list with (security_invoker = true) as
select j.id, j.hcp_job_id, j.job_number, j.description, j.work_status,
       v.start_at as scheduled_start, v.end_at as scheduled_end, v.arrival_window,
       j.on_my_way_at, j.started_at, j.completed_at,
       v.tech_hcp_ids, v.tech_names, j.tags, j.business_unit, j.job_type, j.lead_source,
       j.total_cents, j.balance_cents, j.customer_hcp_id, j.customer_name, j.city, j.zip,
       j.hcp_created_at, j.hcp_updated_at, j.canceled_at, j.deleted_at, j.synced_at,
       v.id as visit_id,
       (select count(*) from public.job_visits x where x.job_id = j.id)::int as visit_count,
       (select count(*) from public.job_visits x where x.job_id = j.id and x.start_at <= v.start_at)::int as visit_number
  from public.job_visits v join public.jobs j on j.id = v.job_id;
revoke all on public.job_visit_list from anon;
grant select on public.job_visit_list to authenticated;
