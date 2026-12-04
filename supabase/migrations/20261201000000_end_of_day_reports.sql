-- End-of-day reports: each technician sums up the day's jobs before logging off.
--
-- One report per person per work day (Central time). Inside it, one line per job: what happened, whether payment
-- was collected, a short note, and what the office needs to do to close it out. When the technician presses
-- Send, the eod-send server function adds each note to the job in Housecall Pro, locks the report, and posts the
-- close-out items to the Customer Watch team chat.
--
-- Security:
--   * Two-step sign-in (aal2) is required for every read and write, like the rest of the job data.
--   * A person reads and writes only their own report. Office, managers and admins read every report.
--   * A job line can only name a job the person may see (can_see_job_id), so nobody reports on someone else's job.
--   * A report can be changed only while it is a draft. Sending, and the Housecall Pro note results, are written
--     only by the eod-send function (service key). Signed-in users cannot set those columns: their insert and
--     update rights are limited to the columns they fill in.
--   * Nothing can be deleted by a signed-in user.

create table public.eod_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles(id),
  user_name text,
  work_date date not null,
  day_note text,                                   -- anything about the day that is not one job: truck, stock, hours
  status text not null default 'draft' check (status in ('draft','sent')),
  sent_at timestamptz,
  watch_posted_at timestamptz,                     -- when the close-out items reached Customer Watch
  watch_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, work_date)
);
create index eod_reports_work_date_idx on public.eod_reports (work_date);

create table public.eod_job_entries (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.eod_reports(id) on delete cascade,
  job_id uuid not null references public.jobs(id),
  outcome text not null check (outcome in
    ('fixed','needs_part','return_visit','quote_given','no_one_home','declined','other')),
  paid text not null default 'not_due' check (paid in ('yes','no','not_due')),
  note text not null default '' check (length(note) <= 4000),
  close_out text not null default '' check (length(close_out) <= 1000),   -- what the office must do; empty = nothing
  hcp_note_status text not null default 'not_sent' check (hcp_note_status in ('not_sent','sent','failed')),
  hcp_note_at timestamptz,
  hcp_note_error text,
  updated_at timestamptz not null default now(),
  unique (report_id, job_id)
);
create index eod_job_entries_job_idx on public.eod_job_entries (job_id);

-- Is this report the signed-in person's own draft?
create or replace function public.is_own_eod_draft(p_report uuid) returns boolean
 language sql stable security definer set search_path to 'public'
as $$ select exists (select 1 from public.eod_reports r where r.id = p_report and r.user_id = auth.uid() and r.status = 'draft'); $$;
revoke execute on function public.is_own_eod_draft(uuid) from public, anon;
grant execute on function public.is_own_eod_draft(uuid) to authenticated, service_role;

-- May the signed-in person read this report? Their own, or any report for office roles.
create or replace function public.can_read_eod(p_report uuid) returns boolean
 language sql stable security definer set search_path to 'public'
as $$
  select public.has_role('csr','admin')
      or exists (select 1 from public.eod_reports r where r.id = p_report and r.user_id = auth.uid());
$$;
revoke execute on function public.can_read_eod(uuid) from public, anon;
grant execute on function public.can_read_eod(uuid) to authenticated, service_role;

-- Keep updated_at current and stop a signed-in user from moving a report to another person or day.
create or replace function public.eod_touch() returns trigger
 language plpgsql set search_path to 'public'
as $$
begin
  new.updated_at := now();
  if tg_table_name = 'eod_reports' and tg_op = 'UPDATE' then
    new.user_id := old.user_id; new.work_date := old.work_date;
  end if;
  if tg_table_name = 'eod_job_entries' and tg_op = 'UPDATE' then
    new.report_id := old.report_id; new.job_id := old.job_id;
  end if;
  return new;
end $$;
create trigger eod_reports_touch before update on public.eod_reports for each row execute function public.eod_touch();
create trigger eod_job_entries_touch before update on public.eod_job_entries for each row execute function public.eod_touch();

alter table public.eod_reports enable row level security;
alter table public.eod_job_entries enable row level security;

-- Signed-in users may fill in only these columns. Status, sending and Housecall Pro results are server-only.
revoke all on public.eod_reports from anon, authenticated;
revoke all on public.eod_job_entries from anon, authenticated;
grant select on public.eod_reports, public.eod_job_entries to authenticated;
grant insert (user_name, work_date, day_note) on public.eod_reports to authenticated;
grant update (user_name, day_note) on public.eod_reports to authenticated;
grant insert (report_id, job_id, outcome, paid, note, close_out) on public.eod_job_entries to authenticated;
grant update (outcome, paid, note, close_out) on public.eod_job_entries to authenticated;
grant all on public.eod_reports, public.eod_job_entries to service_role;

create policy "eod_reports: two-step code required" on public.eod_reports as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "eod_job_entries: two-step code required" on public.eod_job_entries as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());

create policy "eod_reports: own or office reads" on public.eod_reports for select to authenticated
  using (user_id = auth.uid() or public.has_role('csr','admin'));
create policy "eod_reports: staff start their own" on public.eod_reports for insert to authenticated
  with check (user_id = auth.uid() and status = 'draft' and public.has_role('tech','csr','admin'));
create policy "eod_reports: own draft edits" on public.eod_reports for update to authenticated
  using (user_id = auth.uid() and status = 'draft') with check (user_id = auth.uid() and status = 'draft');

create policy "eod_job_entries: own or office reads" on public.eod_job_entries for select to authenticated
  using (public.can_read_eod(report_id));
create policy "eod_job_entries: add to own draft" on public.eod_job_entries for insert to authenticated
  with check (public.is_own_eod_draft(report_id) and public.can_see_job_id(job_id));
create policy "eod_job_entries: edit own draft" on public.eod_job_entries for update to authenticated
  using (public.is_own_eod_draft(report_id)) with check (public.is_own_eod_draft(report_id));
