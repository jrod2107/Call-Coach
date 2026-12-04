-- End of day: jobs with two technicians on them.
--
-- When two technicians share a job, the helper no longer has to write the same thing twice. The helper can pick
-- "Covered by <the other technician>" and the job counts as filled in on their report, with no second note in
-- Housecall Pro. Each technician also sees what the other one put for a shared job.
--
--   * profiles.lead_tech marks the technician who writes the report on a shared job. Set by an admin only, like
--     the other profile flags. On a shared job with a lead tech, only the others can pick "Covered by".
--   * eod_job_entries gets the outcome 'covered' and covered_by (who covers it). The database checks that
--     covered_by is someone else who is on that same job in Housecall Pro.
--   * eod_reports.hcp_employee_id records whose Housecall Pro jobs the report is about, so the office summary can
--     show each technician's own answer on a shared job. It is filled in by the database, not by the page.
--   * eod_co_techs() lets a technician see the other technicians on their jobs and what those technicians put.
--     It returns only jobs the caller may see, needs the 6-digit code, and returns no customer details.

alter table public.profiles add column if not exists lead_tech boolean not null default false;  -- writes the report on shared jobs

alter table public.eod_reports add column if not exists hcp_employee_id text;
update public.eod_reports r set hcp_employee_id = p.hcp_employee_id
  from public.profiles p where p.id = r.user_id and r.hcp_employee_id is null;

alter table public.eod_job_entries drop constraint if exists eod_job_entries_outcome_check;
alter table public.eod_job_entries add constraint eod_job_entries_outcome_check check (outcome in
  ('fixed','needs_part','return_visit','quote_given','no_one_home','declined','other','covered'));
alter table public.eod_job_entries add column if not exists covered_by uuid references public.profiles(id);
alter table public.eod_job_entries add constraint eod_job_entries_covered_check
  check ((outcome = 'covered') = (covered_by is not null));

grant insert (covered_by) on public.eod_job_entries to authenticated;
grant update (covered_by) on public.eod_job_entries to authenticated;

-- A new report remembers the Housecall Pro technician it belongs to.
create or replace function public.eod_report_fill() returns trigger
 language plpgsql security definer set search_path to 'public'
as $$
begin
  if tg_op = 'INSERT' then
    new.hcp_employee_id := (select hcp_employee_id from public.profiles where id = new.user_id);
  else
    new.hcp_employee_id := old.hcp_employee_id;
  end if;
  return new;
end $$;
revoke execute on function public.eod_report_fill() from public, anon, authenticated;
create trigger eod_reports_fill before insert or update on public.eod_reports for each row execute function public.eod_report_fill();

-- "Covered by" must name another person on the same job, and not someone who is covered by you.
create or replace function public.eod_entry_check() returns trigger
 language plpgsql security definer set search_path to 'public'
as $$
declare
  v_owner uuid; v_owner_hcp text; v_cover_hcp text; v_ids text[]; v_owner_lead boolean; v_lead_on_job boolean;
begin
  if new.outcome <> 'covered' then new.covered_by := null; return new; end if;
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
  return new;
end $$;
revoke execute on function public.eod_entry_check() from public, anon, authenticated;
create trigger eod_job_entries_check before insert or update on public.eod_job_entries for each row execute function public.eod_entry_check();

-- The other technicians on the caller's jobs for one day, and what each of them put.
create or replace function public.eod_co_techs(p_date date, p_jobs uuid[])
 returns table (job_id uuid, profile_id uuid, name text, lead_tech boolean, outcome text, paid text, note text,
                close_out text, covered_by uuid, report_status text)
 language sql stable security definer set search_path to 'public'
as $$
  select j.id, p.id, coalesce(nullif(p.display_name, ''), 'Another technician'), p.lead_tech,
         e.outcome, e.paid, e.note, e.close_out, e.covered_by, r.status
    from public.jobs j
    join public.profiles p on p.hcp_employee_id = any(j.tech_hcp_ids) and p.id <> auth.uid()
                          and p.role in ('tech','csr','admin')
    left join public.eod_reports r on r.user_id = p.id and r.work_date = p_date
    left join public.eod_job_entries e on e.report_id = r.id and e.job_id = j.id
   where j.id = any(p_jobs)
     and public.is_aal2()
     and public.has_role('tech','csr','admin')
     and public.can_see_job(j);
$$;
revoke execute on function public.eod_co_techs(date, uuid[]) from public, anon;
grant execute on function public.eod_co_techs(date, uuid[]) to authenticated, service_role;
