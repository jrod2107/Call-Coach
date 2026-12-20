-- Referral partners: other companies we may send a customer to for an install we do not take on
-- (custom work, for example). NOT applied yet: it needs the owner's approval first.
--
-- Nobody is hard-coded. An admin adds a company in Settings and takes it through vetting:
--   status 'not_vetted' -> 'probation' -> 'approved'
-- Call intake offers only 'approved' partners. A partner can be set to 'approved' only when the vetting is
-- on record: license checked, insurance certificate received, two customer references, and a test job.
-- Response speed is kept as a note. Big-box installer networks are not used as partners.
-- The rows hold other businesses' contact details, so they are typed in by an admin and are not in this file.

create table public.referral_partners (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (length(btrim(name)) between 2 and 80),
  phone text check (phone is null or length(phone) <= 40),
  email text check (email is null or length(email) <= 120),
  work text not null default '' check (length(work) <= 200),            -- what they install
  status text not null default 'not_vetted' check (status in ('not_vetted', 'probation', 'approved')),
  license text not null default '' check (length(license) <= 120),      -- license number or details
  license_checked boolean not null default false,
  insurance_received boolean not null default false,                    -- insurance certificate on file
  insurance_expires date,
  reference_1 text not null default '' check (length(reference_1) <= 200),
  reference_2 text not null default '' check (length(reference_2) <= 200),
  test_job text not null default '' check (length(test_job) <= 300),
  response_speed text not null default '' check (length(response_speed) <= 120),
  notes text not null default '' check (length(notes) <= 600),
  updated_at timestamptz not null default now(),
  updated_by_name text,
  -- approved only with the vetting on record
  constraint referral_partners_vetted check (status <> 'approved' or (license_checked and insurance_received
    and btrim(reference_1) <> '' and btrim(reference_2) <> '' and btrim(test_job) <> ''))
);
alter table public.referral_partners enable row level security;
-- Admins see every partner. The office sees only approved ones, which is all Call intake may offer.
create policy "referral partners: admins read all, office reads approved" on public.referral_partners for select to authenticated
  using (public.is_admin() or (status = 'approved' and public.has_role('csr')));
create policy "referral partners: admins add" on public.referral_partners for insert to authenticated
  with check (public.is_admin());
create policy "referral partners: admins edit" on public.referral_partners for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy "referral partners: admins delete" on public.referral_partners for delete to authenticated
  using (public.is_admin());
create trigger referral_partners_touch before update on public.referral_partners
  for each row execute function public.touch_updated_at();
revoke all on public.referral_partners from anon;
