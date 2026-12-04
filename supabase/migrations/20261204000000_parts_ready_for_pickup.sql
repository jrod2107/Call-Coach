-- One more part status: 'ready_for_pickup', for parts the vendor holds for us to collect (store pickup, for
-- example Reliable), which never get a tracking number. It sits between On order and Received.
-- Only the allowed list changes. The existing guard already keeps technicians to Installed and Not used,
-- so only office staff can set this. No new table, no change to who can read parts.
-- Applied to the Call-Coach-CA project on 2026-12-04.
alter table public.parts drop constraint parts_status_check;
alter table public.parts add constraint parts_status_check check (status = any (array[
  'need_to_order','ordered','backordered','shipped','ready_for_pickup','received','installed','returned','credited','cancelled','stocked']));
