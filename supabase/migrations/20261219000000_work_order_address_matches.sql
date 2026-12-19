-- Work orders: spot a request whose job is already in Housecall Pro, by address.
--
-- The Work orders page already says "may already be booked" when a recent job has a matching name in the same zip
-- code or city. A name can be shared, so that stays a hint. An address is a much stronger sign: when a recent job
-- is at the same street address the page shows an alert.
--
-- Street addresses live in job_private, which nobody signed in can read directly. This function compares them in
-- the database and hands back only the work order, the job number and whether the unit matches too. No address
-- leaves the database through it.
--
-- Returns one row per (work order, job) for work orders that are not linked to a job yet (draft, new, contacting):
--   sure = true   same house number, street name and zip code, and the same unit (or neither has a unit)
--   sure = false  same house number, street name and zip code, but the unit differs or only one side has one
--                 (an apartment building: another tenant's job is not this request)
-- Jobs counted: not deleted, not cancelled, created from 30 days before the work order arrived.
--
-- Security: office accounts only (csr or admin), with the two-step code, the same as work orders themselves.
-- Read only. Signed-out visitors cannot call it.

-- "1204 N. Main Street" -> "1204 main". Null when the text has no house number.
create or replace function public.addr_key(p text) returns text
language sql immutable set search_path to 'public' as $$
  with t as (
    select w, n from regexp_split_to_table(btrim(regexp_replace(lower(coalesce(p, '')), '[^a-z0-9]+', ' ', 'g')), ' ')
      with ordinality as x(w, n)
  )
  select case when (select w from t where n = 1) ~ '^[0-9]+$'
    then (select w from t where n = 1) || ' ' ||
         (select w from t where n > 1 and w not in ('n','s','e','w','ne','nw','se','sw','north','south','east','west') order by n limit 1)
  end;
$$;

-- "Apt. 4B", "#4b", "Unit 4 B" -> "4b". Empty when there is no unit.
create or replace function public.unit_key(p text) returns text
language sql immutable set search_path to 'public' as $$
  select regexp_replace(regexp_replace(lower(coalesce(p, '')), '\m(apt|apartment|unit|ste|suite|bldg|building|lot|no|number)\M', '', 'g'), '[^a-z0-9]+', '', 'g');
$$;

create or replace function public.work_order_address_matches()
returns table (work_order_id uuid, job_number text, sure boolean)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not (public.is_aal2() and public.has_role('csr', 'admin')) then
    raise exception 'Office accounts only, with the two-step code.';
  end if;
  return query
    select w.id, j.job_number::text, public.unit_key(w.unit) = public.unit_key(p.street2)
      from public.work_orders w
      join public.jobs j
        on j.deleted_at is null and j.canceled_at is null and j.job_number is not null
       and left(coalesce(j.zip, ''), 5) = left(w.zip, 5)
       and j.hcp_created_at >= coalesce(w.received_on, w.created_at::date) - 30
      join public.job_private p on p.job_id = j.id
     where w.status in ('draft', 'new', 'contacting')
       and nullif(btrim(coalesce(w.hcp_job_number, '')), '') is null
       and length(left(coalesce(w.zip, ''), 5)) = 5
       and public.addr_key(w.street) is not null
       and public.addr_key(w.street) = public.addr_key(p.street)
       and not exists (select 1 from public.work_orders o
                        where o.id <> w.id and btrim(coalesce(o.hcp_job_number, '')) = j.job_number::text);
end $$;

revoke execute on function public.addr_key(text) from public, anon;
revoke execute on function public.unit_key(text) from public, anon;
revoke execute on function public.work_order_address_matches() from public, anon;
grant execute on function public.addr_key(text) to authenticated;
grant execute on function public.unit_key(text) to authenticated;
grant execute on function public.work_order_address_matches() to authenticated;
