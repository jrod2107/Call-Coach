-- Service zones: room for two outlines from the owner's map. To be applied with the owner's approval.
--
-- kind 'zone' (every existing row) is a priced area.
-- kind 'service_area' is the outer edge of everywhere the company goes ("Full Service Area" on the map).
--   A spot outside it gets the "outside our service area" warning.
-- kind 'warranty_area' is the area where manufacturer warranty jobs (for example Speed Queen) are accepted
--   ("$125 Area" on the map). Home warranty jobs are accepted anywhere in the service area.
-- The two outlines are saved inactive with no fee, so Job pricing never offers them as zones.
-- The outlines are loaded straight into the database, like the zones. No customer data.
-- Access rules are unchanged: staff (csr, admin, tech) read, admins change.

alter table public.service_zones
  add column kind text not null default 'zone' check (kind in ('zone', 'service_area', 'warranty_area'));
create unique index service_zones_one_outline_each on public.service_zones (kind) where kind <> 'zone';
