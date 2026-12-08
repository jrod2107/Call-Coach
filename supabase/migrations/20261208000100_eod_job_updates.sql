-- End of day: update a job after the report was sent.
--
-- A sent report stays locked: what was sent is kept as it was. When something changes on a job afterwards, the
-- technician presses "Update this job" and says what changed. The eod-update server function then:
--   * saves the update here (a history: every update is kept),
--   * changes the job line on the report to the new result, payment and office to-do, so the office summary
--     shows where the job stands now,
--   * adds a new "Update" note to the job in Housecall Pro (the first note is not changed), and
--   * posts the change to the Customer Watch team chat as a new message.
--
-- Security:
--   * Two-step sign-in (aal2) is required to read updates, like the rest of the job data.
--   * Updates are read by the report's owner, and by office, managers and admins (can_read_eod).
--   * Nobody signed in can write here directly. Only eod-update (service key) writes, after it has checked, as the
--     signed-in person, that the report is their own and already sent.
--   * Nothing can be deleted by a signed-in user.

create table public.eod_job_updates (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.eod_job_entries(id) on delete cascade,
  report_id uuid not null references public.eod_reports(id) on delete cascade,
  job_id uuid not null references public.jobs(id),
  user_id uuid not null references public.profiles(id),
  outcome text not null check (outcome in ('fixed','needs_part','return_visit','quote_given','no_one_home','declined','other')),
  paid text not null check (paid in ('yes','no','not_due')),
  note text not null check (length(btrim(note)) between 1 and 4000),          -- what changed
  close_out text not null default '' check (length(close_out) <= 1000),
  created_at timestamptz not null default now(),
  hcp_note_status text not null default 'not_sent' check (hcp_note_status in ('not_sent','sent','failed')),
  hcp_note_at timestamptz,
  hcp_note_error text,
  watch_status text not null default 'not_sent' check (watch_status in ('not_sent','posted','failed')),
  watch_error text
);
create index eod_job_updates_report_idx on public.eod_job_updates (report_id);
create index eod_job_updates_entry_idx on public.eod_job_updates (entry_id);

alter table public.eod_job_updates enable row level security;
revoke all on public.eod_job_updates from anon, authenticated;
grant select on public.eod_job_updates to authenticated;
grant all on public.eod_job_updates to service_role;

create policy "eod_job_updates: two-step code required" on public.eod_job_updates as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "eod_job_updates: own or office reads" on public.eod_job_updates for select to authenticated
  using (public.can_read_eod(report_id));
