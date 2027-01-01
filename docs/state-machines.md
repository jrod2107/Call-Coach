# State machines of the City Appliance Hub

What can be in which state, what may move it, what must always be true, and where today's code gets it wrong. Written
from the code on `main` at commit `b0a6156` (Dec 25, 2026), the live database rules, and tests that ran that code
against a throwaway database.

**Who this is for.** Anyone changing or rebuilding the Hub. You need nothing but this file and the repository.

**If you are rebuilding, read it like this:**

* **States, Moves** and **Must stay true** are behavior to keep.
* **Do not copy** lists bugs in today's code. Each one was reproduced unless it says otherwise. A rebuild must not repeat them.
* [Patterns to use everywhere](#patterns-to-use-everywhere) prevents most of them at once.

**What was assumed about the rebuild.** Its plan was not available here. This file assumes that Housecall Pro stays the
source of truth for jobs and customers, that the Supabase database and the server functions stay, and that the pages are
what gets replaced. If the database is replaced as well, the rules in "Must stay true" have to move with it.

**Where the fixes are.** "Fixed in PR #37" has three parts. Its database rules and server functions have been live since
Dec 31, 2026. Its pages go live when the pull request is merged to `main`, so if you are reading this on `main`, all of it
is live. "Open" means no fix is written. File and line numbers under "Evidence" point at the code from before the fixes.

**Keeping this current.** A change to a status, a move, a guard or a retry changes this file in the same pull request, with
a test in `ops/tests/states`. Run them all with `node ops/tests/states/run.mjs` (its first lines say what it needs).

## Contents

1. [Work orders](#1-work-orders)
2. [Work order email](#2-work-order-email)
3. [Parts](#3-parts)
4. [Stock items](#4-stock-items)
5. [Labels](#5-labels)
6. [Jobs and visits copied from Housecall Pro](#6-jobs-and-visits-copied-from-housecall-pro)
7. [Making a job in Housecall Pro](#7-making-a-job-in-housecall-pro)
8. [End of day report](#8-end-of-day-report)
9. [Triage](#9-triage)
10. [To book](#10-to-book)
11. [Accounts, sign-in and kept-back pages](#11-accounts-sign-in-and-kept-back-pages)
12. [Smaller ones](#12-smaller-ones)
13. [Patterns to use everywhere](#patterns-to-use-everywhere)
14. [Bugs by impact](#bugs-by-impact)
15. [What a rebuild could miss](#what-a-rebuild-could-miss)

---

## 1. Work orders

Table `work_orders`, page `workorders/`. A job someone else sends us (property manager, warranty company, manufacturer).
Office accounts only, with the 6-digit code.

| State | Meaning |
|---|---|
| `draft` | Made from an email. Nobody has checked it. |
| `new` | Checked, customer not contacted yet |
| `contacting` | Trying to reach them |
| `booked` | Linked to an intake, or to a job that was already booked |
| `done` | Closed |
| `cancelled` | Cancelled. Can be reopened. |

| From | To | What moves it | Condition |
|---|---|---|---|
| (none) | `draft` | Mail collector | One per email |
| (none) | `new` | "Save work order" | Has a company, and a contact name or phone |
| `draft` | `new` | "Looks right: move to To book" | Same |
| `draft` | `cancelled` | "Not a work order" | |
| `new` | `contacting` | Logging a call, voicemail, text or email (not a note), or by hand | |
| `contacting` | `new` | By hand | |
| `new`, `contacting` | `booked` | Linking a finished intake, or an existing job with a ticked acknowledgement | An intake, or a job number plus who linked it |
| `booked` | `done` | By hand | |
| `done` | `booked` | By hand | Keeps the same intake |
| `booked` | `contacting` | "Wrong job? Unlink" | Only when linked without an intake, and no invoice recorded |
| any but `cancelled` | `cancelled` | "Cancel", pressed twice | |
| `cancelled` | where it was | "Reopen" | From a draft: back to `draft`. Linked: `booked`. Otherwise `contacting`. |

Three more machines run beside the status on the same record:

* **Approval:** `not_needed`, `needed`, `requested`, `approved`, `denied`. Any to any, by hand. Shown only while the order is open.
* **Money** (implicit): no invoice, then `invoice_sent_on`, then `paid_on`.
* **Portal** (implicit): `portal_note` set and `portal_updated` false means their website still has to be updated.

**Must stay true**

* `booked` and `done` need an intake, or a job number plus the name of who linked it (check `work_orders_booked_needs_intake`).
* One intake belongs to at most one work order (unique `intake_id`).
* A linked order is `booked`, `done` or `cancelled`, never earlier.
* An invoice needs a link. A payment needs an invoice.
* Every status change is written to `work_order_events` by the database.
* A draft is never treated as a lead until a person confirms it.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| A cancelled draft reopens as `contacting`, so it was never checked | Cancel, then Reopen | `workorders/index.html:666` | Fixed in PR #37 |
| Saving puts back old values over a colleague's changes | Two people have the same order open, and Save sends every field | `workorders/index.html:569` | Fixed in PR #37 |
| Logging a call un-cancels an order | It was cancelled after the page loaded | `workorders/index.html:576` | Fixed in PR #37 |
| Any status can be set from any other, linked orders can be early, a payment can exist without an invoice | An old screen. The database checks only the booking rule. | `guards.test.mjs` | Fixed in PR #37 |

## 2. Work order email

Table `work_order_mail` (one row per email) and `collector_config` (how far it has read). Function `work-order-collect`,
every 10 minutes and by hand from Work orders. It reads mail and never changes the mailbox.

| State | Meaning |
|---|---|
| (no row) | Not handled yet |
| `error`, 1 or 2 attempts | Failed, will be tried again |
| `error`, 3 attempts | Given up. Shown on the page. |
| `draft` | Became a draft work order |
| `duplicate` | Same company and number as an order we have. A note was added there. |
| `update` | A follow-up. A note was added to the order it names. |
| `ignored` | Not a work order, or the company's auto-import is off |

| From | To | What moves it |
|---|---|---|
| (no row) or `error` 1 to 2 | `draft`, `duplicate`, `update`, `ignored` | The reader understood it |
| (no row) or `error` 1 to 2 | `error` plus one attempt | Reader or mailbox failed. The run stops there and starts again at this email next time. |
| `error` 2 | `draft` with nothing filled in | Third failure: saved with the original text, for a person to fill in |

The reading position (`watermark:google:<mailbox>`) only moves past an email that is finished.

**Must stay true**

* No email from a known sender is ever lost: after three failures it is a bare draft or a visible error.
* A company with auto-import off is never imported.
* One email makes at most one work order.
* One run at a time.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| Two drafts from one email | The timer and "Check the mailbox now" overlap | `work-order-collect/index.ts:232` | Fixed in PR #37 |
| Two drafts from one email | The draft saves, its log line does not, and the next run starts over | same | Fixed in PR #37 |
| One email Gmail will not open stops all mail behind it for good | The failure was not counted as an attempt | `work-order-collect/index.ts:406`, `gmail.ts:111` | Fixed in PR #37 |
| The same block on the Microsoft 365 connection, which is the one the live Hub used on Dec 25, 2026 | One email Microsoft will not open stops that inbox on every run | The Microsoft part of `work-order-collect/index.ts`, read in the code | Open |
| A cancelled order that is sent again never shows up | It matches the cancelled one and only leaves a note there | `work-order-collect/index.ts:105` | Fixed in PR #37 |
| A follow-up note is written twice | The note saves, its log line does not | Read in the code, not reproduced | Open |
| With more than 1,000 unread emails, the oldest are skipped | Gmail lists newest first and the walk stops after 10 pages | `gmail.ts`, not reproduced | Open |

## 3. Parts

Table `parts`, page `parts/`. A part ordered for one job.

`need_to_order` → `ordered` ⇄ `backordered` → `shipped` or `ready_for_pickup` → `received` → `installed`, or
`returned` → `credited`, or `stocked`. `cancelled` ends it.

| From | To | What moves it | Who |
|---|---|---|---|
| (none) | `need_to_order` | Request, End of day "Needs a part", or a signed-off triage part | Office, technician |
| (none) | `ordered`, `shipped` | "Already ordered" request | Office |
| `need_to_order` | `ordered` | "Order", with a vendor. Sets PO number and `ordered_on`. | Office |
| `ordered` | `backordered` | Clears the ETA | Office |
| `backordered` | `ordered` | | Office |
| `ordered`, `backordered` | `shipped` | Adding a tracking number, or "Shipped" without one | Office |
| `ordered`, `backordered`, `shipped` | `ready_for_pickup` | "Ready for pickup" | Office |
| on order, any step | `received` | "Receive", or a supplier invoice. Sets `received_on` and `return_by`. | Office |
| `received` | `installed` | "Mark installed" | Office, technician |
| `received` | `returned` | "Not used" | Office, technician |
| `returned` | `credited` | Credit came back | Office |
| `received`, `returned` | `stocked` | "Keep as stock". `part_to_stock()` makes the stock items in the same step. | Office |
| any but finished | `cancelled` | Pressed twice | Parts lead, manager, admin |
| any but `stocked` | any step | "Move this part to", for corrections | Office |

Implicit on top of the status:

* **Job rule** (`job_rule`): undecided, wait for `all` parts, or go with `any`. Kept the same on every open part of a job.
* **Triage part due:** `triage` is true and it is 10 days since ordering, or another part on that job was installed.
* **Visit booked:** a `received` part whose job has a visit on a later day than it arrived.

**Must stay true**

* A technician can only mark a `received` part installed or not used, and never sees order details as editable.
* `stocked` is final. From then on the part lives in Stock.
* A date belongs to a step the part has reached. Moving it back clears the later dates.
* Every status change is written to `part_events` by the database.
* A part "on the Parts desk" means every step before installed, including `ready_for_pickup`.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| One part is moved to stock twice, so stock counts double | An old screen moves a `stocked` part back, then "Keep as stock" again | `guards.test.mjs` | Fixed in PR #37 |
| A part that arrived goes back to backordered | The button was pressed on a list loaded before it arrived | `parts/index.html:164` | Fixed in PR #37 |
| Saving a note wipes tracking and cost a colleague just added | Save sends every field | `parts/index.html:485` | Fixed in PR #37 |
| A part moved back to ordered still has a received date | "Move this part to" leaves later dates | `parts/index.html:446` | Fixed in PR #37 |
| A part set straight to ready for pickup has no order date | It was left out of the list. One such part is live. | `parts/index.html:446` | Fixed in PR #37 |
| A technician can mark a part installed that never arrived | An old screen, or a direct change | `guards.test.mjs` | Fixed in PR #37 |
| Order and received dates a day ahead | See [dates](#dates-are-central-time) | `parts/index.html:105` | Fixed in PR #37 |

## 4. Stock items

Table `stock_items`, page `stock/`. One row per physical part on a shelf or truck.

| From | To | What moves it | Who |
|---|---|---|---|
| (none) | `in_stock` | Scan in, supplier invoice, "Keep as stock" | Office, stock, technician (scan) |
| `in_stock` | `held` | Hold for a job number | Office, stock, technician |
| `held` | `in_stock` | Release | same |
| `in_stock`, `held` | `used` | Use on a job. A held one only on its own job. | same |
| `in_stock` | `sold` | Sold on eBay, with a price | Office, stock |
| `in_stock`, `held` | `removed` | Pressed twice | Office, stock |
| `used`, `sold`, `removed` | `in_stock` | "Put back" | Office, stock |

Beside it: **purpose** (`undecided`, `keep`, `ebay`) and the implicit eBay stage: to list (`ebay` and no
`ebay_listed_on`), listed, sold.

**Must stay true**

* `held` always has a job number, and only `held` does. The database fills in who and when.
* `used` has a job and a date. `sold` has a date. Other states have neither.
* A technician cannot change what a part is or cost, and cannot bring back a used, sold or removed one.
* Two people can never take the same item: every change names the state it expects (`updItem` in `stock/index.html`). This is the model for the other pages.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| A part held for one job is used on another | It was held after the page loaded, and "Use" accepted any active item | `stock/index.html:640` | Fixed in PR #37 |
| A technician can bring back a used, sold or removed item | The database checked only the new state | `guards.test.mjs` | Fixed in PR #37 |
| A sold item put back still shows as sold and listed | Sold fields were not cleared | `guards.test.mjs` | Fixed in PR #37 |
| An item used on a job can still be listed on eBay | Nothing reminds anyone to end the listing | Read in the code | Open |

## 5. Labels

`label_printed_at` on `stock_items` and `parts`, shared file `labels.js`. Two states: waiting (empty) and printed (a time).
Stock waits from the moment it is scanned in. A job part waits once it is `received`. "Print label again" sets it back
to waiting. A person confirms that the labels came out, because the Hub cannot see the printer. Technicians look, but do not print.

**Must stay true:** opening the print file is not the same as printed. No bugs found.

## 6. Jobs and visits copied from Housecall Pro

Tables `jobs`, `job_visits`, `job_private`, function `jobs-sync`. A read-only copy, refreshed every 10 minutes for 7 days
back to 45 days ahead, and every hour for the last 60 days.

`work_status` belongs to Housecall Pro: `needs scheduling`, `scheduled`, `in progress`, `complete unrated`,
`complete rated`, `user canceled`, `pro canceled`. The Hub never sets it. Implicit states the pages work out:

| State | Test |
|---|---|
| Live | `deleted_at` and `canceled_at` are empty |
| Unscheduled | no `scheduled_start` |
| Has several visits | more than one row in `job_visits` |
| Booked again | the last visit is on a later day than the parts arrived |

**Must stay true**

* The copy shows what Housecall Pro has now. A job that left the list is asked for by itself.
* A job's visits are swapped in one step. Nobody ever sees a job between "old visits gone" and "new visits in".
* An older read never replaces a newer one.
* Pages that ask "what is on this day" read visits (`job_visit_list`), never the job's own start and end.
* Phone, address and notes are in `job_private`, read only through `job_details()`, which checks access and logs the look.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| A job taken off the schedule, moved months out, or deleted keeps its old date for good | It is no longer in the list, so nothing updates it. At least one live job is stuck like this. | `jobs-sync/index.ts:195` | Fixed in PR #37 |
| A job loses all its visits | They are deleted first, and the insert fails or the run is cut off | `jobs-sync/index.ts:244` | Fixed in PR #37 |
| An old visit time comes back | The 10-minute and hourly runs overlap | `jobs-sync/index.ts:244` | Fixed in PR #37 |
| An old value on the job itself comes back | Same overlap. It heals on the next run. | Read in the code | Open |

## 7. Making a job in Housecall Pro

Function `hcp`, action `job_create`, used by Call intake and by "Add to Housecall Pro now" on Work orders. Today there is no state at
all: every request makes a job. The fix adds table `hcp_job_requests`, one row per distinct request:

| State | Meaning | Next request with the same contents |
|---|---|---|
| (no row) | Never asked, or Housecall Pro turned it down | Makes the job |
| `asking` | Being made now | Refused for a minute, then treated as `unknown` |
| `made` | Here is the job | Within 15 minutes, gets that job back. Later, makes a new one. |
| `unknown` | No answer came | Looks among the customer's jobs first, and makes one only if it is not there |

On the work order, `job_make_started_at` says someone has started. It is let go when the job was surely not made, and kept
when nobody can tell, with a button for "I checked and it is not there".

**Must stay true**

* One request, however often it is repeated, makes at most one job.
* "No answer" is never treated as "it failed".
* No customer details are kept in the request record.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| Two jobs for one call or work order | Double press, two people, or a retry after a lost answer | `hcp/index.ts:178` | Fixed in PR #37 |
| Two customers for one tenant | The job step fails and the retry starts from the customer step | `workorders/index.html:604` | Fixed in PR #37 |
| Two customers for one caller | Creating a customer has no request record of its own, so a lost answer in Call intake can still repeat it | Read in the code | Open |

## 8. End of day report

Tables `eod_reports`, `eod_job_entries`, `eod_job_updates`, page `eod/`, functions `eod-send` and `eod-update`. The Hub's
only automatic writing into Housecall Pro.

**Report:** `draft` → `sent`. One per technician per day. No way back. Sending needs an answer on every job.

**Answer on a job:** `fixed`, `needs_part`, `return_visit`, `diagnosed` (Diagnostic only), `quote_given`, `no_one_home`, `declined`,
`other`, or `covered` (another technician's report has it). It is picked on End of day or tapped on the visit on Home; both save the
same line on the same draft. **Payment:** `yes`, `no`, `not_due`.

**Note to Housecall Pro**, on each answer and each later update. The post to Customer Watch follows the same machine:

| From | To | What moves it |
|---|---|---|
| `not_sent` | `sending` | One call claims it |
| `not_sent` | `not_needed` | The job is covered by someone else |
| `failed`, or `sending` for over 2 minutes | `sending` | "Try again". Looks in Housecall Pro for the same note before adding it. |
| `sending` | `sent` (`posted` for Customer Watch) | It arrived, or it was already there |
| `sending` | `failed` | Refused, or no answer |

Before PR #37 there is no `sending` and no `not_needed`, which is the cause of most bugs below.

**Update:** after sending, a job can be updated any number of times. Each is a new row, a new note and a new post. What was
sent first stays. The answer on the job shows the newest update.

**Visit results:** `visit_results()` gives one row per job per day, and `daily_visit_counts()` adds up the day for the office. A visit has
two facts, kept apart. *How it ended* is the answer above, counted as soon as it is saved, also from a draft. *Why we went* is worked out:

| Why | When |
|---|---|
| `part_install` | The last answer on the job was `needs_part` |
| `callback`, `possible` | The last answer was `fixed` within 90 days, or the job is tagged "Possible callback" and nobody has worked on it yet |
| `other_return` | Any other return trip |
| `install` | Tagged "Install", or called an install |
| `first` | None of these. "No one home" does not count as having been there. |

`callback` moves from `possible` to `yes` or `no`, by an admin only, and can be changed later. `visit_facts` keeps what a person corrected: why
we went, the callback answer, and the office's answer where no technician gave one.

**Must stay true**

* A visit is one job on one day. Two technicians on it count once: the lead tech's answer, then a sent one, then the newest.
* An answered visit stays on its day, also after Housecall Pro moves the visit or cancels the job.
* Only answered visits are in the numbers, and the number answered is always shown beside them.
* A possible callback is never in the callback count. A technician or the office cannot take it off.
* The office's answer never covers up a technician's.
* A sent report never changes. Lock it first, then read what to send.
* Each note reaches Housecall Pro once, whatever is pressed, repeated or cut off.
* One failed job never stops the notes after it.
* Covered means someone else on the job has an answer that is not itself covered. A lead tech cannot be covered.
* A technician can retry their own notes after the job has moved to another day or person.
* An update that goes out late says so, and does not claim to be the result now.
* The screen says "in Housecall Pro" only when every note is.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| Notes and posts go out two or three times | Send pressed twice, a retry after a lost answer, or a save that failed after the note went in | `eod-send/index.ts:150` to `175` | Fixed in PR #37 |
| One lost answer stops the rest of the report | No handling per job | `eod-send/index.ts:167` | Fixed in PR #37 |
| The report changes while it is being sent | It is locked last | `eod-send/index.ts:175` | Fixed in PR #37 |
| A failed note can never be sent again | The job left the technician's window, so the retry says "You cannot see this job." | `eod-send/index.ts:154` | Fixed in PR #37 |
| The same update is saved, noted and posted again | Retry after a lost answer | `eod-update/index.ts:139` | Fixed in PR #37 |
| An old update sent late says "Result now" | | `eod-update/index.ts:157` | Fixed in PR #37 |
| Two technicians each say the other covered the job, so nobody reports | Rule written down but not enforced | `eod.test.mjs` | Fixed in PR #37 |
| Typing or a second job is lost | Two saves before the report exists, or typing while the first save is on its way | `eod/index.html:204` | Fixed in PR #37 |
| A report goes out without an answer that failed to save | Send did not look | `eod/index.html:259` | Fixed in PR #37 |
| "Every note is in Housecall Pro" when one was never sent | The page counts only `failed` | `eod/index.html:365` | Fixed in PR #37 |
| "Try again" refuses to work | A job was added after sending and has no answer | `eod/index.html:259` | Fixed in PR #37 |
| A part ready for pickup counts as not ordered | Missing from the list | `eod/index.html:109` | Fixed in PR #37 |
| Customer Watch can get a post twice | No answer came, and the chat cannot be asked. The person is told to look first. | By design of the chat | Cannot be fully fixed |

No doubled notes were found in the live data (all 35 sent notes were checked on Dec 25, 2026).

## 9. Triage

Tables `job_triage`, `job_triage_parts`, `job_triage_messages`, page `triage/`, function `job-triage`.

* **Job:** `needs` ⇄ `triaged`. Marking it triaged needs a parts call: `none`, `needed` or `unsure`. Going back clears it.
* **Draft by Claude** (implicit): never drafted, drafted (`ai_at`), and with PR #37 failed (`ai_failed_at`, tried again after a day).
* **Suggested part:** `suggested` → `approved`, which makes the part on the Parts desk in the same step, or `declined`. Both are final. Only through `triage_sign_off()` and `triage_decline()`.

**Must stay true**

* Only a manager or technician signs off a part. Whoever suggested a part can also decline it.
* A part is signed off once, and needs a part number.
* A new draft replaces only Claude's own undecided suggestions. Parts people suggested or decided stay.
* What a person typed about the unit wins over Claude.
* Name, address and phone never go to Claude.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| The same suggestions two or three times | Draft pressed twice, or while the timer is drafting | `job-triage/index.ts:169` | Fixed in PR #37 |
| Six jobs that always fail stop all others from being drafted | The timer takes the first six without a draft, every time | `job-triage/index.ts:220` | Fixed in PR #37 |
| A job is triaged without a parts call | The check looked only at the moment of the change | `guards.test.mjs` | Fixed in PR #37 |

## 10. To book

Page `tobook/`, table `booking_marks`. A list worked out from four sources: work orders in `new` or `contacting`, jobs with
`received` parts, calls saved without a booking in the last 30 days, and jobs whose status needs the office.

**Job status** (PR #52) is worked out by the database function `job_statuses`, never stored: `follow_up`, `waiting`,
`scheduled`, `confirmed`, `in_progress`, `reschedule`, `done_unpaid`, `paid`, `cancelled`, `lost`, `no_update`. The office
can set `follow_up`, `waiting`, `reschedule` or `lost` (`job_status_marks`), which stands until something newer happens. A
booked visit always wins. A confirmation (`visit_confirmations`) belongs to one visit time. The full rules are at the top of
`supabase/migrations/20261229000000_job_statuses.sql`.

**Mark**, one per item: none, `confirmed`, `hold` (needs a date), `no_answer` (counts tries), `scheduled`, `cleared`.
Any to any, by the office. The database stamps who and when.

| Where an item shows | Test |
|---|---|
| Follow up today | `no_answer` from an earlier day, or a `hold` whose date has come |
| Confirmed ready to book | `confirmed` |
| Already scheduled | marked `scheduled` (for a job with a status, one day only), or a visit after the parts arrived |
| Its own list | everything else |

**Must stay true**

* An item leaves the list only when it is really booked. When in doubt, it stays.
* "Already scheduled" and a visit count only for the parts that were in by then.
* A call drops off when a later call from the same number was booked.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| A job with a new part disappears, so nobody books the visit | The visit was before the newest part, but after the first | `tobook/index.html:159` | Fixed in PR #37 |
| Same, after an old "Already scheduled" mark | Marks never end | `tobook/index.html:108` | Fixed in PR #37 |
| "Confirmed ready to book" stays after the visit has been and gone | Marks never end | Read in the code | Open for work orders, calls and jobs without a status. With a status, a mark older than the status no longer counts (PR #52). |

## 11. Accounts, sign-in and kept-back pages

**Role** (`profiles.role`): `pending` (every new account) → `csr`, `tech`, `stock` or `admin`, set by an admin. Flags on
top: `manager` and `parts_lead` go with `csr`, `senior` with `tech`.

**Sign-in:** signed out → password → 6-digit code → open. The code is asked for again after 14 days on a device. The
database itself also requires the code for customer data.

**Kept-back page** (`gate.js`): sign in → code if needed → opening → open, or no access, or could not load. A device that has
opened the page before can open its saved copy when offline.

**Must stay true:** `pending` sees nothing. The database and the server functions decide access. A page only decides what it shows.

**Do not copy**

| Bug | How it is reached | Evidence | State |
|---|---|---|---|
| The sign-in screen gets stuck on "Checking…" or "Signing in…" | The page content did not load once. Pressing again does nothing until a reload. | `gate.js:41`, `gate.js:103` | Fixed in PR #37 |

## 12. Smaller ones

* **Intake outcome** (`intakes.outcome`): `job`, `lead`, `incomplete`. Set when the call is saved. A `job` can link one work order. The Call intake and call coach pages are kept outside the repository and are not described here.
* **Install price** (`install_prices.lane`): `standard` (may have a price), `custom` and `not_offered` (never a price). Admins change it.
* **Restock** (worked out): minimum on the plan, minus what is on the shelf, minus `on_order`. Scanning in lowers `on_order`.
* **Route suggestion** (`schedule/suggest.js`): only in the page. Nothing is saved to Housecall Pro. A pinned stop keeps its place and time.
* **Company auto-import** (`work_order_source_processes.auto_import`): on or off. Off means its mail is never opened.
* **Menu, theme and menu order:** kept on the device only.

---

## Patterns to use everywhere

Nearly every bug here is one of these five.

1. **Say what you expect.** A change of state names the state the person saw (`update … where id = X and status = 'ordered'`). If nothing changed, tell them someone else got there first and refresh. Never write a status from an old screen.
2. **Send only what changed.** A Save button sends the fields this person edited, not the whole form.
3. **Claim before you act outside.** Before writing to Housecall Pro or a chat, move the row to an "in progress" state that only one caller can get. Record the result after. Let a dead claim expire.
4. **No answer is its own state.** After a lost answer, look for the result before trying again. Never assume failure.
5. **One step in the database.** Delete-then-insert, or two saves that belong together, go in one database function.

And one for time:

### Dates are Central time

A "today" that is saved or compared is the date in America/Chicago. On `main`, Home, Parts, Stock, To book and Work orders
use the date of the device (`parts/index.html:105`, `stock/index.html:117`, `tobook/index.html:87`,
`workorders/index.html:115`, `home/index.html:84`). For staff in the Philippines that is a day ahead for most of the Central working day,
so ordered, received, installed, used, sold and invoice dates can be saved a day late. End of day already does it right.
PR #37 fixes the five pages. The database has the same trap: `current_date` there is not Central time, so pages send the date themselves.
No live part has a wrong date from this so far (checked Dec 25, 2026).

## Bugs by impact

Each issue groups bugs with one cause, and says what to keep and what not to copy.

| Order | Issue | What it costs |
|---|---|---|
| 1 | [#38 End of day notes reach Housecall Pro twice, get stuck, or are lost](https://github.com/jrod2107/Call-Coach/issues/38) | Wrong or missing notes on customer jobs, and answers a technician typed that disappear |
| 2 | [#39 The same job or customer is created twice in Housecall Pro](https://github.com/jrod2107/Call-Coach/issues/39) | Duplicate jobs and customers in the system everyone works from |
| 3 | [#40 Jobs moved or removed in Housecall Pro keep their old date in the Hub](https://github.com/jrod2107/Call-Coach/issues/40) | The schedule, To book and Tech Home show visits that are not happening |
| 4 | [#41 Work order email: one bad email blocks the rest, and orders are doubled or missed](https://github.com/jrod2107/Call-Coach/issues/41) | Work that companies send us is not seen, or is handled twice |
| 5 | [#42 A page left open undoes what someone else just did](https://github.com/jrod2107/Call-Coach/issues/42) | Colleagues silently lose each other's changes |
| 6 | [#43 The database accepts moves that should never happen](https://github.com/jrod2107/Call-Coach/issues/43) | Stock counted twice, orders that skip review, dates that contradict the status |
| 7 | [#44 To book hides a job whose part arrived after the last visit](https://github.com/jrod2107/Call-Coach/issues/44) | A customer waits for a visit nobody knows to book |
| 8 | [#45 Dates are saved a day ahead for staff in the Philippines](https://github.com/jrod2107/Call-Coach/issues/45) | Wrong order, received, installed and invoice dates |
| 9 | [#46 Automatic triage gets stuck on jobs that fail, and doubles suggestions](https://github.com/jrod2107/Call-Coach/issues/46) | New jobs get no draft, and the same part is suggested twice |
| 10 | [#47 Sign-in gets stuck on "Signing in" when a page fails to load once](https://github.com/jrod2107/Call-Coach/issues/47) | Someone cannot get into a page until they think to reload it |
| 11 | [#48 The repository does not match the live system](https://github.com/jrod2107/Call-Coach/issues/48) | A rebuild from the repository alone would leave things out |

## What a rebuild could miss

* **The live table `vendor_quotes`** (a vendor's price and stock for a part number, kept as history) and its view `vendor_quotes_latest` (the newest per part, vendor and branch) are in the live database but in no migration. So are the functions `rank_part_quotes`, `part_sell_price`, `search_knowledge`, `vendor_quotes_guard`, `vendor_quotes_to_catalog`, `desk_ask_deleted` and `desk_ask_to_knowledge`. A database built from the repository alone lacks them.
* **Seven live server functions are not in the repository**, among them the ones the call coach page uses. List the functions in Supabase before replacing anything.
* **Tables older than the migrations** (profiles, intakes, calls, the coach and desk tables) have no "create table" in the repository. `ops/tests/states/base.sql` holds plain stand-ins for tests, not the real definitions.
* **More than End of day writes to Housecall Pro**, although `CLAUDE.md` said it was the only one until PR #37. End of day is the only automatic one. The `hcp` function, used from Call intake and Work orders by office staff, can also create and change customers, add addresses, create jobs and leads, add job notes, change line items, and add or remove tags.
* **Page content for Call intake, the call coach and the desk** lives in the table `protected_pages`, not in the repository.
* **The timers** (mail every 10 minutes, job copy every 10 minutes and hourly, triage twice an hour, backup nightly) are database jobs, set up in the migrations.
