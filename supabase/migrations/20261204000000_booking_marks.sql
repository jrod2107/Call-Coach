-- To book: the office's marks on each item waiting for a date.
--
-- One row per item on the To book page. An item is a work order (kind 'wo', key = work order id), a job with parts
-- in (kind 'job', key = job number, or 'name:<customer>' when the part has no job number), or a saved call
-- (kind 'lead', key = intake id). The page reads the items from their own tables as before; this table only holds
-- what the office decided about each one:
--   confirmed   checked with the technician and the customer, ready to book now
--   hold        waiting on something (for example the customer is away) until hold_until
--   no_answer   someone tried the customer and did not reach them; tries counts the attempts
--   cleared     the mark was taken off (rows are never deleted from the page)
-- Who set it and when is filled in by the database, not the page.
--
-- Office accounts only (csr, which includes managers and parts leads, and admin), with the 6-digit code.

create table public.booking_marks (
  kind        text not null check (kind in ('wo','job','lead')),
  item_key    text not null check (length(item_key) between 1 and 200),
  state       text not null check (state in ('confirmed','hold','no_answer','cleared')),
  hold_until  date,
  note        text check (note is null or length(note) <= 300),
  tries       integer not null default 0,
  set_by      uuid references auth.users(id) on delete set null,
  set_by_name text,
  set_at      timestamptz not null default now(),
  primary key (kind, item_key),
  constraint booking_marks_hold_date check (state <> 'hold' or hold_until is not null)
);

-- Stamp who and when, count "no answer" tries, and stop a mark from being moved to another item.
create or replace function public.booking_marks_stamp() returns trigger
 language plpgsql set search_path to 'public'
as $$
begin
  if tg_op = 'UPDATE' then
    new.kind := old.kind; new.item_key := old.item_key;
  end if;
  new.set_at := now();
  if auth.uid() is not null then
    new.set_by := auth.uid();
    select coalesce(nullif(display_name,''), email) into new.set_by_name from public.profiles where id = auth.uid();
  end if;
  if new.state = 'no_answer' then
    new.tries := (case when tg_op = 'UPDATE' and old.state = 'no_answer' then old.tries else 0 end) + 1;
  else
    new.tries := 0;
  end if;
  if new.state <> 'hold' then new.hold_until := null; end if;
  return new;
end $$;
create trigger booking_marks_stamp before insert or update on public.booking_marks
  for each row execute function public.booking_marks_stamp();

alter table public.booking_marks enable row level security;

-- Signed-in users may fill in only these columns. Who, when and the try count come from the trigger.
-- kind and item_key are in the update grant only so the page can save with one "insert or update" call;
-- the trigger keeps them unchanged on update. No delete for anyone signed in.
revoke all on public.booking_marks from anon, authenticated;
grant select on public.booking_marks to authenticated;
grant insert (kind, item_key, state, hold_until, note) on public.booking_marks to authenticated;
grant update (kind, item_key, state, hold_until, note) on public.booking_marks to authenticated;
grant all on public.booking_marks to service_role;

create policy "booking_marks: two-step code required" on public.booking_marks as restrictive for all to authenticated
  using (public.is_aal2()) with check (public.is_aal2());
create policy "booking_marks: office reads" on public.booking_marks for select to authenticated
  using (public.has_role('csr','admin'));
create policy "booking_marks: office adds" on public.booking_marks for insert to authenticated
  with check (public.has_role('csr','admin'));
create policy "booking_marks: office changes" on public.booking_marks for update to authenticated
  using (public.has_role('csr','admin')) with check (public.has_role('csr','admin'));
