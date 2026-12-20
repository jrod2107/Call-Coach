-- Install price list: what the office quotes for an installation, and the rules around it.
-- Applied 2026-12-20 with the owner's approval. Prices and rules were typed in the same day (29 rows).
--
-- One row per thing that can be quoted:
--   kind 'install' = an installation (washer hook-up, dishwasher, disposal with our unit, ...)
--   kind 'supply'  = a supply the customer may need (water line, dryer duct). These are estimates:
--                    the technician gives the exact price on site.
-- lane says what the office does with it:
--   'standard'    = set price, quoted on the phone
--   'custom'      = no set price. Needs photos and the owner's look first; referral is the default.
--   'not_offered' = we do not do this (for example water heaters).
-- price is empty when there is no set price. The rows hold the company's own numbers and are typed in by an
-- admin on the Job pricing page, under Prices. They are not in this file because the repository is public.
-- No customer data is kept in these tables.

create table public.install_prices (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z0-9_]{2,40}$'),
  appliance text not null check (length(btrim(appliance)) between 1 and 60),
  name text not null check (length(btrim(name)) between 1 and 120),
  kind text not null default 'install' check (kind in ('install', 'supply')),
  lane text not null default 'standard' check (lane in ('standard', 'custom', 'not_offered')),
  price numeric(10,2) check (price is null or price >= 0),
  unit text not null default 'each' check (unit in ('each', 'per foot', 'per hour')),
  conditions text not null default '' check (length(conditions) <= 400),
  active boolean not null default true,
  sort integer not null default 0,
  updated_at timestamptz not null default now(),
  -- a set price only makes sense on the standard lane
  check (lane = 'standard' or price is null)
);
alter table public.install_prices enable row level security;
create policy "install prices: staff read" on public.install_prices for select to authenticated
  using (public.has_role('csr', 'admin', 'tech'));
create policy "install prices: admins add" on public.install_prices for insert to authenticated
  with check (public.is_admin());
create policy "install prices: admins edit" on public.install_prices for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy "install prices: admins delete" on public.install_prices for delete to authenticated
  using (public.is_admin());
create trigger install_prices_touch before update on public.install_prices
  for each row execute function public.touch_updated_at();
revoke all on public.install_prices from anon;

-- Install rules, on the one settings row. All empty until the owner sets them.
--   install_travel_base      the area fee the install prices already cover
--   install_travel_free_to   areas with a fee up to this add nothing; farther areas add (area fee - base)
--   install_custom_first_hour  the minimum visit when a customer insists on us for custom work: the first hour
--   install_custom_hourly      each hour after the first
alter table public.pricing_settings
  add column install_travel_base numeric(10,2) check (install_travel_base is null or install_travel_base >= 0),
  add column install_travel_free_to numeric(10,2) check (install_travel_free_to is null or install_travel_free_to >= 0),
  add column install_custom_first_hour numeric(10,2) check (install_custom_first_hour is null or install_custom_first_hour >= 0),
  add column install_custom_hourly numeric(10,2) check (install_custom_hourly is null or install_custom_hourly >= 0);
