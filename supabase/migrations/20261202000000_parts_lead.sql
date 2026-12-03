-- Parts lead: an office account that runs parts, between Office (csr) and Manager.
-- Stored as profiles.parts_lead = true on a csr account, the same way Manager is stored, so every
-- "csr or admin" rule keeps working unchanged. Only an admin can set it (profiles can only be updated by admins).
--
-- A parts lead can do three things that were manager only:
--   cancel a part on the Parts desk,
--   receive supplier invoices into Stock (the invoice-read server function checks is_parts_lead itself),
--   see the intake lists of issues and brands typed under "Other".
-- A parts lead still cannot: sign off Triage parts, add or edit vendors and stock locations, delete anything,
-- or edit Triage's instructions. Those stay with managers and admins.
-- is_parts_lead() is true for admins, managers, and csr accounts with the flag.
alter table public.profiles add column if not exists parts_lead boolean not null default false;

create or replace function public.is_parts_lead() returns boolean
 language sql stable security definer set search_path to 'public'
as $$
  select exists (select 1 from public.profiles where id = auth.uid()
    and (role = 'admin' or (role = 'csr' and (manager or parts_lead))));
$$;
revoke execute on function public.is_parts_lead() from public, anon;
grant execute on function public.is_parts_lead() to authenticated, service_role;

-- Intake lists: managers and parts leads read them. Deleting stays manager only.
alter policy "intake_other_issues: managers read" on public.intake_other_issues using (public.is_parts_lead());
alter policy "intake_other_brands: managers read" on public.intake_other_brands using (public.is_parts_lead());
alter policy "intake_other_issues: managers read" on public.intake_other_issues rename to "intake_other_issues: managers and parts leads read";
alter policy "intake_other_brands: managers read" on public.intake_other_brands rename to "intake_other_brands: managers and parts leads read";

-- parts_guard: unchanged except that a parts lead may also cancel a part.
create or replace function public.parts_guard()
 returns trigger language plpgsql set search_path to 'public'
as $function$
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
  end if;
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' and not public.is_parts_lead() then
    raise exception 'Only a parts lead, manager or admin can cancel a part.';
  end if;
  return new;
end $function$;
