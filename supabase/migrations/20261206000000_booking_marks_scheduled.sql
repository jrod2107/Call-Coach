-- To book: a fourth mark, "scheduled" (Already scheduled). The office uses it when a visit is booked but the page
-- cannot tell on its own (for example a part entered without a job number). The item moves to the closed
-- "Already scheduled" list at the bottom of To book. Access rules are unchanged: office and admin, with the code.
alter table public.booking_marks drop constraint booking_marks_state_check;
alter table public.booking_marks add constraint booking_marks_state_check
  check (state in ('confirmed','hold','no_answer','scheduled','cleared'));
