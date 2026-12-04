-- Regular property managers on file (written 2026-12-02, applied by the owner on 2026-12-04 after work_order_companies).
-- The approval-process list in Company settings also holds each company's contact details and whether it is one of
-- our regular property managers. The call intake lists the regulars as buttons; picking one skips the contact boxes,
-- and the details on file go into the property manager note on the Housecall Pro job. Regulars do not prepay.
-- A standing pre-approved amount, when on file, means the intake does not ask for one.
-- Managers can now change this list as well as admins. Office staff still only read it.

alter table public.work_order_source_processes
  add column regular boolean not null default false,
  add column contact_name text,
  add column contact_phone text,
  add column contact_email text,
  add column preapproved text,
  alter column process set default '';

drop policy "source processes: admin adds" on public.work_order_source_processes;
drop policy "source processes: admin edits" on public.work_order_source_processes;
drop policy "source processes: admin removes" on public.work_order_source_processes;
create policy "source processes: manager adds" on public.work_order_source_processes for insert to authenticated with check (public.is_manager());
create policy "source processes: manager edits" on public.work_order_source_processes for update to authenticated using (public.is_manager()) with check (public.is_manager());
create policy "source processes: manager removes" on public.work_order_source_processes for delete to authenticated using (public.is_manager());

-- Which companies are regulars and their contacts are business details, set on the Settings page, not in this file.
