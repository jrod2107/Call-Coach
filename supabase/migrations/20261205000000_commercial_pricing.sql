-- Commercial job pricing: the owner's commercial rates, kept in the one-row price settings.
-- Owner's decisions 2026-12-05. These are the company's own numbers; nothing is copied from anyone else.
--
-- A commercial job = service call (by visit type) + labor by the hour + parts (same part pricing rule).
--   Service call: normal $200, same-day emergency $350, after hours (after 6 pm, weekends) $350,
--                 return visit with a part $100, return visit caused by our mistake $0.
--   Labor: $150 an hour; after hours x1.5. At least 60 minutes, then billed by 15 minutes.
--   Shipping: our freight cost plus 10% handling, as its own line.
--
-- No new table: the columns join public.pricing_settings, which already has row level security
-- (office, technicians and admins read; only admins change it; signed-out visitors get nothing).

alter table public.pricing_settings
  add column com_call            numeric(10,2) not null default 200 check (com_call >= 0),
  add column com_emergency_call  numeric(10,2) not null default 350 check (com_emergency_call >= 0),
  add column com_after_hours_call numeric(10,2) not null default 350 check (com_after_hours_call >= 0),
  add column com_return_call     numeric(10,2) not null default 100 check (com_return_call >= 0),
  add column com_hourly          numeric(10,2) not null default 150 check (com_hourly >= 0),
  add column com_after_hours_mult numeric(4,2) not null default 1.5 check (com_after_hours_mult between 1 and 5),
  add column com_min_minutes     integer       not null default 60  check (com_min_minutes between 0 and 480),
  add column com_step_minutes    integer       not null default 15  check (com_step_minutes between 1 and 120),
  add column com_ship_handling   numeric(5,4)  not null default 0.10 check (com_ship_handling between 0 and 1);

-- Commercial parts (owner's yes 2026-12-05; this row was added to the live database that day).
-- Many commercial parts come with no wholesale price, so the sell price starts from our cost on a sliding
-- markup: high on cheap parts, lower on expensive ones, never below a 25% margin.
-- $20 -> $40, $100 -> $158, $300 -> $420, $1,000 -> $1,333. Job pricing picks this class for commercial jobs.
insert into public.pricing_models (name, service_charge, m, r, force_cost, min_margin, is_default, sort)
select 'Commercial', 0, 2.75, 2.96, true, 0.25, false, coalesce(max(sort), 0) + 1 from public.pricing_models
where not exists (select 1 from public.pricing_models where name = 'Commercial');
