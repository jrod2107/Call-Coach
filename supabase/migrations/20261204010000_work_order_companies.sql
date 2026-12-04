-- Work orders: one list of the companies that send us work orders, and a service zone check on each import.
-- Asked for by the owner on 2026-12-04. NOT applied yet: it goes live only with the owner's yes.
--
-- The existing approval-process list (work_order_source_processes) becomes the company list. Each company now has:
--   kind         Property manager, Warranty company, Manufacturer or Other
--   other_names  other names the company uses in its emails, so they all land under one company
--   senders      the part after the @ of the addresses its work orders come from
--   auto_import  whether the mail collector turns its emails into drafts. Off means its emails are never opened.
-- The approval process may now be left blank, for companies that need none.
-- The company rows themselves are business details and are entered on the Settings page, not kept in this file.
-- Access stays as it was: office reads, only an admin adds, edits or removes.
--
-- work_orders.zone_check records where the work order's address falls on the zone map, worked out by the mail
-- collector when it imports one:
--   inside_warranty_area   inside the manufacturer warranty area
--   inside_service_area    inside the Full Service Area but outside the manufacturer warranty area
--   outside_service_area   outside the Full Service Area
--   not_found              the address could not be found on the map
-- Manufacturer warranty jobs are taken only inside the manufacturer warranty area; home warranty jobs anywhere in the Full Service Area.
-- No new table, so no new access rules: work_orders keeps its office-only rules.

alter table public.work_order_source_processes
  add column kind text not null default 'property_manager' check (kind in ('property_manager','warranty','oem','other')),
  add column other_names text[] not null default '{}',
  add column senders text[] not null default '{}',
  add column auto_import boolean not null default true,
  alter column process set default '';

-- Sender domains must be real domains and never a public email service (that would open everyone's mail).
create or replace function public.work_order_companies_check() returns trigger language plpgsql set search_path to 'public' as $$
declare d text; clean text[] := '{}'; n text; names text[] := '{}';
begin
  new.name := btrim(new.name);
  if length(new.name) < 2 or length(new.name) > 80 then raise exception 'Type the company name (2 to 80 letters).'; end if;
  new.process := coalesce(new.process, '');
  foreach d in array coalesce(new.senders, '{}') loop
    d := lower(btrim(d));
    if d = '' then continue; end if;
    d := regexp_replace(d, '^.*@', '');
    if d !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' then
      raise exception '"%" is not a domain. Use the part after the @, for example reply.equips.com.', d; end if;
    if d in ('gmail.com','yahoo.com','outlook.com','hotmail.com','icloud.com','aol.com','live.com','msn.com','me.com','mycityappliance.com') then
      raise exception '% cannot be a work order sender. Adding it would open email from anyone using it.', d; end if;
    if not d = any(clean) then clean := clean || d; end if;
  end loop;
  if coalesce(array_length(clean, 1), 0) > 10 then raise exception 'That is too many senders for one company.'; end if;
  new.senders := clean;
  foreach n in array coalesce(new.other_names, '{}') loop
    n := btrim(n);
    if n = '' or lower(n) = lower(new.name) then continue; end if;
    if length(n) > 80 then raise exception 'Other names must be under 80 letters.'; end if;
    if not exists (select 1 from unnest(names) x where lower(x) = lower(n)) then names := names || n; end if;
  end loop;
  if coalesce(array_length(names, 1), 0) > 15 then raise exception 'That is too many other names for one company.'; end if;
  new.other_names := names;
  return new;
end $$;
revoke execute on function public.work_order_companies_check() from public, anon, authenticated;
create trigger work_order_companies_check before insert or update on public.work_order_source_processes
  for each row execute function public.work_order_companies_check();

alter table public.work_orders
  add column zone_check text check (zone_check in ('inside_warranty_area','inside_service_area','outside_service_area','not_found'));
