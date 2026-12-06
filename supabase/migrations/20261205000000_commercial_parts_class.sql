-- Commercial job pricing, part 1 of 2: the Commercial price class for parts.
-- Commercial parts (owner's yes 2026-12-05; this row was added to the live database that day).
-- Many commercial parts come with no wholesale price, so the sell price starts from our cost on a sliding
-- markup: high on cheap parts, lower on expensive ones, never below a 25% margin.
-- $20 -> $40, $100 -> $158, $300 -> $420, $1,000 -> $1,333. Job pricing picks this class for commercial jobs.
insert into public.pricing_models (name, service_charge, m, r, force_cost, min_margin, is_default, sort)
select 'Commercial', 0, 2.75, 2.96, true, 0.25, false, coalesce(max(sort), 0) + 1 from public.pricing_models
where not exists (select 1 from public.pricing_models where name = 'Commercial');
