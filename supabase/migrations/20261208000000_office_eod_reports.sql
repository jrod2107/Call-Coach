-- Office end-of-day report: each CSR confirms the jobs they booked today before logging off.
--
-- The list fills itself from the intakes the CSR saved today through the intake guide. For each job the CSR picks
-- New, Reschedule or Callback and says whether any further details are needed. A job booked outside the guide can be
-- added by job number. Send report locks it and posts a short summary to the Customer Watch team chat (the
-- office-eod-send server function does that, not the page).
--
-- Reschedule (a good return): the customer needed to move their appointment, or we go back to install a part.
-- Callback (a bad return): the customer has a recurring issue within 30 days of our visit and we go back to see why.
--
-- Intakes also start recording WHO WAS SIGNED IN when they were saved (booked_by). Until now only the name picked in
-- the guide was kept (intakes.csr), which is not tied to an account. The database fills booked_by itself, so the
-- intake guide does not change and nobody can save an intake in someone else's name.
--
-- Security:
--   * Two-step sign-in (aal2) is required for every read and write, like the rest of the job data.
--   * Office staff (csr) and admins write only their own report. Managers and admins read every report. A CSR who
--     is not a manager reads only their own. Technicians and the "stock" and "pending" roles see nothing.
--   * A report can be changed only while it is a draft. Sending and the Customer Watch result are written only by
--     the office-eod-send function (service key): signed-in users' insert and update rights are limited to the
--     columns they fill in.
--   * A job line can only name a job the person may see.
--   * A signed-in user can remove a line only from their own draft (a job added by mistake). Reports themselves
--     cannot be deleted by anyone signed in.

-- ---------- who booked each intake ----------
alter table public.intakes add column if not exists booked_by uuid references public.profiles(id) default auth.uid();
create index if not exists intakes_booked_by_created_idx on public.intakes (booked_by, created_at);

create or replace function public.intakes_booked_by() returns trigger
 language plpgsql set search_path to 'public'
as $$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.booked_by := auth.uid(); end if;   -- the signed-in person, whatever was sent
  else
    new.booked_by := old.booked_by;                                        -- never changes after saving
  end if;
  return new;
end $$;
drop trigger if exists intakes_booked_by on public.intakes;
create trigger intakes_booked_by before insert or update on public.intakes for each row execute function public.intakes_booked_by();

-- ---------- the reports ----------
create table public.office_eod_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles(id),
  user_name text,
  work_date date not null,
  day_note text not null default '' check (length(day_note) <= 2000),
  status text not null default 'draft' check (status in ('draft','sent')),
  sent_at timestamptz,
  watch_posted_at timestamptz,
  watch_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, work_date)
);
create index office_eod_reports_work_date_idx on public.office_eod_reports (work_date);

create table public.office_eod_entries (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.office_eod_reports(id) on delete cascade,
  intake_id uuid references public.intakes(id) on delete set null,   -- booked through the intake guide
  job_id uuid references public.jobs(id),                             -- the job, when known (always for hand-added)
  added_by_hand boolean not null default false,
  kind text check (kind in ('new','reschedule','callback')),        -- empty until the CSR picks; required to send
  details_needed boolean,                                             -- "Any further details needed?" empty until answered
  details text not null default '' check (length(details) <= 1000),
  updated_at timestamptz not null default now(),
  check (intake_id is not null or job_id is not null),
  unique (report_id, intake_id),
  unique (report_id, job_id)
);
create index office_eod_entries_job_idx on public.office_eod_entries (job_id);
create index office_eod_entries_intake_idx on public.office_eod_entries (intake_id);

create or replace function public.is_own_office_eod_draft(p_report uuid) returns boolean
 language sql stable security definer set search_path to 'public'
as $$ select exists (select 1 from public.office_eod_reports r where r.id = p_report and r.user_id = auth.uid() and r.status = 'draft'); $$;
revoke execute on function public.is_own_office_eod_draft(uuid) from public, anon;
grant execute on function public.is_own_office_eod_draft(uuid) to authenticated, service_role;

create or replace function public.can_read_office_eod(p_report uuid) returns boolean
 language sql stable security definer set search_path to 'public'
as $$
  select public.is_manager()
      or exists (select 1 from public.office_eod_reports r where r.id = p_report and r.user_id = auth.uid());
$$;
revoke execute on function public.can_read_office_eod(uuid) from public, anon;
grant execute on function public.can_read_office_eod(uuid) to authenticated, service_role;

-- Keep updated_at current and stop a signed-in user from moving a report or a line somewhere else.
create or replace function public.office_eod_touch() returns trigger
 language plpgsql set search_path to 'public'
as $$
begin
  new.updated_at := now();
  if tg_table_name = 'office_eod_reports' then
    new.user_id := old.user_id; new.work_date := old.work_date;
  else
    new.report_id := old.report_id; new.intake_id := old.intake_id; new.job_id := old.job_id; new.added_by_hand := old.added_by_hand;
  end if;
  return new;
end $$;
create trigger office_eod_reports_touch before update on public.office_eod_reports for each row execute function public.office_eod_touch();
create trigger office_eod_entries_touch before update on public.office_eod_entries for each row execute function public.office_eod_touch();

alter table public.office_eod_reports enable row level security;
alter table public.office_eod_entries enable row level security;

revoke all on public.office_eod_reports from anon, authenticated;
revoke all on public.office_eod_entries from anon, authenticated;
grant select on public.office_eod_reports, public.office_eod_entries to authenticated;
grant insert (user_name, work_date, day_note) on public.office_eod_reports to authenticated;
grant update (user_name, day_note) on public.office_eod_reports to authenticated;
grant insert (report_id, intake_id, job_id, added_by_hand, kind, details_needed, details) on public.office_eod_entries to authenticated;
grant update (kind, details_needed, details) on public.office_eod_entries to authenticated;
grant delete on public.office_eod_entries to authenticated;
grant all on public.office_eod_reports, public.office_eod_entries to service_role;

create policy "office_eod_reports: two-step code required" on public.office_eod_reports as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "office_eod_entries: two-step code required" on public.office_eod_entries as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());

create policy "office_eod_reports: own or managers read" on public.office_eod_reports for select to authenticated
  using ((user_id = auth.uid() and public.has_role('csr','admin')) or public.is_manager());
create policy "office_eod_reports: office starts their own" on public.office_eod_reports for insert to authenticated
  with check (user_id = auth.uid() and status = 'draft' and public.has_role('csr','admin'));
create policy "office_eod_reports: own draft edits" on public.office_eod_reports for update to authenticated
  using (user_id = auth.uid() and status = 'draft' and public.has_role('csr','admin'))
  with check (user_id = auth.uid() and status = 'draft');

create policy "office_eod_entries: own or managers read" on public.office_eod_entries for select to authenticated
  using (public.has_role('csr','admin') and public.can_read_office_eod(report_id));
create policy "office_eod_entries: add to own draft" on public.office_eod_entries for insert to authenticated
  with check (public.has_role('csr','admin') and public.is_own_office_eod_draft(report_id)
              and (job_id is null or public.can_see_job_id(job_id)));
create policy "office_eod_entries: edit own draft" on public.office_eod_entries for update to authenticated
  using (public.is_own_office_eod_draft(report_id)) with check (public.is_own_office_eod_draft(report_id));
create policy "office_eod_entries: remove from own draft" on public.office_eod_entries for delete to authenticated
  using (public.is_own_office_eod_draft(report_id));
