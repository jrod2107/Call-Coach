-- The bare minimum a throwaway database needs before supabase/migrations can be replayed on it: the roles, the
-- sign-in helpers and the three tables that are older than the migrations folder. Test use only, never applied live.
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema extensions; create schema auth; create schema storage; create schema cron; create schema net; create schema vault;
grant usage on schema public, extensions, auth, storage to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
create extension pgcrypto schema extensions;

create table auth.users (id uuid primary key, email text);
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt()->>'sub', '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select auth.jwt()->>'role' $$;

create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;

create table cron.job (jobname text primary key, schedule text, command text);
create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job values (n,s,c) on conflict (jobname) do update set schedule=s, command=c; select 1::bigint $$;
create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname=n; select true $$;
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as $$ select 1::bigint $$;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade, email text, display_name text, role text not null default 'csr',
  created_at timestamptz not null default now(), constraint profiles_role_check check (role in ('admin','csr')));
create table public.calls (
  id uuid primary key default gen_random_uuid(), csr uuid references auth.users(id), started_at timestamptz, ended_at timestamptz, caller_number text,
  direction text, facts jsonb, transcript jsonb, note text, quoted boolean default false, booked boolean default false,
  created_at timestamptz not null default now(), queue_name text, is_queue boolean not null default false, customer_name text, csr_name text, summary text);
create table public.intakes (
  id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(), csr text, outcome text default 'incomplete',
  customer jsonb, units jsonb, globals jsonb, note text, fee_total integer, hcp_customer_id text, hcp_job_id text,
  constraint intakes_outcome_check check (outcome in ('job','lead','incomplete')));
alter table public.profiles enable row level security;
alter table public.calls enable row level security;
alter table public.intakes enable row level security;
create function public.is_admin() returns boolean language sql stable security definer set search_path = public as
$$ select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin') $$;
create policy "profiles: read own or admin" on public.profiles for select to authenticated using (id = auth.uid() or public.is_admin());
create policy "calls: csr inserts own" on public.calls for insert to authenticated with check (csr = auth.uid());
create policy "calls: read own or admin" on public.calls for select to authenticated using (csr = auth.uid() or public.is_admin());
create function public.touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
create function public.knowledge_touch() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
create function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as
$$ begin insert into public.profiles (id, email) values (new.id, new.email); return new; end $$;
create table public.pricing_models (
  id uuid primary key default gen_random_uuid(), name text not null unique, service_charge numeric(10,2) not null default 0, m numeric(8,4) not null,
  r numeric(8,4) not null, force_cost boolean not null default false, min_margin numeric(4,3) not null default 0.40, is_default boolean not null default false,
  sort integer not null default 0, updated_at timestamptz not null default now());
-- Coach and desk tables: only their names and the rules the migrations replace matter here.
create table public.household_contacts (id uuid primary key default gen_random_uuid());
create table public.callback_decisions (id uuid primary key default gen_random_uuid(), needs_review boolean, reviewed_at timestamptz);
create table public.desk_asks (id uuid primary key default gen_random_uuid(), status text);
create table public.coach_rules (id uuid primary key default gen_random_uuid());
create table public.playbook (id uuid primary key default gen_random_uuid());
create table public.knowledge (id uuid primary key default gen_random_uuid(), status text, updated_at timestamptz);
do $$ declare t text; begin
  foreach t in array array['household_contacts','callback_decisions','desk_asks','coach_rules','playbook','knowledge'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
  foreach t in array array['intakes','household_contacts','callback_decisions'] loop
    execute format('create policy "authenticated full access" on public.%I for all to authenticated using (true) with check (true)', t);
  end loop;
end $$;
create policy "allow_insert_calls" on public.calls for insert to anon with check (true);
create policy "calls: team reads" on public.calls for select to authenticated using (true);
create policy "desk_asks: team reads" on public.desk_asks for select to authenticated using (true);
create policy "rules: team reads" on public.coach_rules for select to authenticated using (true);
create policy "playbook: team reads" on public.playbook for select to authenticated using (true);
create policy "knowledge: team reads active" on public.knowledge for select to authenticated using (true);
