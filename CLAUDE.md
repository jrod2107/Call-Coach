# Project rules

This is the internal service platform for an appliance repair company. It is being built step by step to
replace Housecall Pro. The owner is not a programmer: explain things in plain language, without jargon.

This file is public (the repository is public). Never put secrets, customer details or staff contact details in it.

## Standing rules

1. **Publish only with the owner's explicit approval, each time.** Publishing means pushing to `main`, which
   updates the live site. Database changes and server function deploys are live changes too: say so before
   making them, and get approval first.
2. **One session publishes.** Other chats are for discussion and exploration. If more than one session edits
   this folder, only one of them pushes. Before every push: fetch `origin/main`, read the full diff of what is
   about to go out, and leave out anything that is not yours or was not approved.
3. **Never handle secrets.** Do not enter the owner's passwords, and do not read, print, store or paste API
   keys or tokens anywhere (chat, files, commits). The owner enters secrets personally in the Supabase dashboard.
4. **Security first, checked proactively on every build.** Customer data is private and for office roles only.
   - Access is enforced in the database (row level security) and in server functions, never only in the page.
   - Every new table gets row level security and rules in the same change. Test the rules as each role
     (signed out, technician, office, manager, admin) before calling the work done.
   - Every server function checks the caller's profile role itself. "Signed in" is not enough.
   - Run the Supabase security advisor after any database change.
5. **Deleting data needs the owner's explicit confirmation**, naming what will be deleted.
6. **Do not copy code, designs or licensed data from competitors** or from the parts Blue Book.
7. **Do not commit** the `.claude/` folder, prototype pages, exports, or anything containing customer data.
8. **Report honestly.** Say what was tested and how, and what was not. The local preview cannot sign in, so
   pages are tested with stand-in data and rules are tested in the database; say so when that is the case.

## How it is built

- Static pages on GitHub Pages, one folder per tool: `home`, `intake`, `tobook`, `schedule`, `jobs`, `eod`,
  `triage`, `workorders`, `pricing`, `zones`, `parts`, `stock`, `settings`. The call coach is the root `index.html`.
- Shared files at the root: `config.js` (settings), `shell.js` (the menu), `app.css` (the look), `auth.js` (sign-in,
  the staff profile and the two-step check, used by every signed-in page), `jobstatus.js` (job status names and form), `visitresults.js` (the words for how a visit ended and why we went), `gate.js` (the sign-in screen for pages
  whose content is kept in the database, not on the web host).
- Supabase project "CA-Hub" (it was first named "Call-Coach-CA"): database, sign-in, server functions (`supabase/functions`), scheduled jobs.
  Every database change is also saved as a file in `supabase/migrations`.
  `config.js` makes every browser call to a server function run in the database's region (us-east-2), so staff
  overseas are not slowed by functions running far from the database. Keep new function calls on `fetch` or
  `functions.invoke` so they pick this up.
- Work orders arrive by email: server function `work-order-collect` checks the office mail every 10 minutes and
  saves drafts for the office to review. It reads Google Workspace, read-only (`gmail.ts`), once the Google secrets
  and `collector_config` "google_mailbox" are set; until then it uses the old Microsoft 365 connection. Failsafe: an
  email that cannot be read three times is still saved as a draft with nothing filled in, and when the AI reader
  itself is down the run reports a problem. Checks are in `ops/tests`; run them after changing the collector.
  It opens only mail from the general sender list and from companies on the
  Settings company list with auto-import on; a company with auto-import off is never opened. Each import is matched
  to a company by name or other names and checked against the zone map (`work_orders.zone_check`): manufacturer
  warranty jobs only inside the "Manufacturer warranty area", others anywhere in the "Full Service Area".
- Housecall Pro is still the source of truth for jobs and customers. The Jobs page is a read-only copy,
  refreshed every 10 minutes (hourly for the last 60 days). The only automatic write-back is the End of day report: it
  adds each technician's job notes to the job in Housecall Pro (`eod-send`, `eod-update`). Office staff also create and
  change customers, jobs, notes and tags there from Call intake and Work orders (server function `hcp`).
- States and moves (work orders, parts, stock, jobs, End of day, triage) are in `docs/state-machines.md`. A change to a
  status, a move or a retry changes that file and a test in `ops/tests/states` in the same pull request.
- A job can have several visits. Housecall Pro gives each job one schedule from its first visit to the end of its
  last, so the sync also keeps every visit in `job_visits` (read through the view `job_visit_list`, one row per visit,
  same access rules as jobs). Schedule, Tech Home and End of day read visits; pages that need "when is this job"
  per day should too.
- Route suggestions: the Schedule page's Route view can suggest a shorter order for one technician's day
  (`schedule/suggest.js`). It only suggests; nothing changes in Housecall Pro. Rules: stops stay in their half
  of the day, pinned stops keep their place and time, calendar blocks are walls, and each stop is checked
  against the customer's arrival window (not the 1-hour calendar block); a later window means "confirm with the
  customer". Drive times come from Google (server function `route-times`, map positions only, office roles with
  the 6-digit code); without Google it falls back to the straight-line estimate and says so. While
  `crewTogether` is true in `intake/schedule-settings.js` the day is one crew route; set it to false when the
  techs run separate routes, and a job with two techs is then pinned in both routes so they meet there.
- Manufacturer warranty calls on Call intake: inside the "Manufacturer warranty area" (plus the Lockhart zone) the
  customer pays nothing; outside it the home owner pays the diagnostic fee and the manufacturer pays the part and
  labor. The page works this out from the address, so "who's paying" is not asked. These calls are booked further
  out: "Best spots" leaves out the first `warrantyMinDays` days (`intake/schedule-settings.js`).
- Job statuses: every job has one status (Booked waiting to schedule, Scheduled, Confirmed appointment, In progress, Needs a
  reschedule, Follow up with customer, Work done not paid, Paid and closed, Cancelled, No update), worked out by the
  database function `job_statuses` from visits, sent End of day reports, parts and Housecall Pro. A booked visit always
  wins, and what the office sets (`job_status_marks`, with a reason) stands only until something newer happens.
  `visit_confirmations` holds one answer per visit time, so a moved visit must be confirmed again. Reasons live in
  `job_status_reasons`; managers edit them in Settings. Names and looks are in `jobstatus.js`, shared by To book and
  Jobs. Nothing is written back to Housecall Pro. Tests: `ops/tests/states`.
- Visit results: each visit has two facts, how it ended (the End of day answer, which a technician can tap on the visit on Home) and why
  we went (worked out by the database function `visit_results`; corrections are in `visit_facts`). `daily_visit_counts` adds up
  the day for End of day, Daily summary, and counts answers from drafts too. Only an admin confirms a callback. The words are in
  `visitresults.js`. Housecall Pro's Job type is not used for results. Tests: `ops/tests/states`.
- Install prices: the list the office may quote lives in `install_prices` (set price, custom with no set price, or
  not offered; supplies are estimates) with the travel and custom-work rules on `pricing_settings`. Everyone on Job
  pricing can read it under "Install prices"; admins edit it under Prices. The prices are typed in, never put in the
  repository. Installs farther out add the area fee minus the base fee; custom work is never priced on the phone.
- Install referral partners: companies we may send a customer to for an install we do not take on live in
  `referral_partners`, edited by admins in Settings. Each has a status (not vetted, on probation, approved); the
  database refuses "approved" until the license check, insurance certificate, two customer references and a test job
  are on record. Call intake offers only approved partners, on custom installs, and names nobody when there are none.
  Never write a partner into a page.
- Roles live in `profiles`: `admin`, `csr` (office), `tech`, `stock`, `pending`. Manager is `csr` with
  `manager = true`. Parts lead is `csr` with `parts_lead = true`: it can cancel a part, receive supplier invoices
  and see the intake "Other" lists, nothing else a manager can. Senior technician is `tech` with `senior = true`.
  Helper functions: `has_role`, `is_admin`, `is_manager`, `is_parts_lead` (also true for managers and admins),
  `can_see_job`.
- Two-step sign-in (the 6-digit code) is required by the database for job data, intakes, call transcripts and
  work orders, and by the Housecall Pro lookup functions.
- Backups: `backups.take()` copies every table nightly into `backups.snapshots` (30 days kept, plus monthly
  for a year). `select * from backups.restore_test()` rehearses a restore without touching live data.
- Off-site copy: the office Mac fetches the latest snapshot at 3 am (catch-up at noon), encrypts it, and saves
  it to the NAS folder "CA Hub Backup", keeping 90 days. Scripts are in `ops/nas-backup`; the installed copy
  runs from `~/Library/Application Support/CAHubBackup` under launchd (`com.cityappliance.cahub-backup`), log
  in `~/Library/Logs/cahub-backup.log`. The download key and the encryption passphrase live only in the Mac's
  Keychain; the database holds only the key's hash. Not covered yet: sign-in accounts and uploaded files.

## Known gaps (remove each line when fixed)

- Each page still decides for itself which roles may open it (its `allowed()` check). The database is what
  enforces access; keep these page checks in step with `shell.js` when a role changes.
- There is no test copy of the site or database. Changes go straight to live.
- No idle sign-out. No spending limits on the AI-backed server functions.
- GitHub Pages hosting must change before payments or a customer portal. (Supabase is on the Pro plan.)

## Layout rules

- One menu on every page (`shell.js`): left side on desktop, bottom bar on phones with at most five items. The
  standard order is the same for everyone, except technicians: they get "My day" (Home, Schedule, Parts desk,
  End of day, which are also their phone bar) and then "More" for the rest. Home is their Tech Home: today's
  visits, the End of day status and their parts. Each person can reorder their own menu in Settings, under My menu;
  that order is kept on the device and never changes which pages a role can open.
- On desktop the button with three lines at the top of the menu folds it away to a slim strip of icons (each icon
  shows its page name on hover) and brings it back. Each person's choice is kept on the device. Phones are unchanged.
- Light or dark view is each person's choice (Settings, My account, or the button at the bottom of the menu), kept on
  the device. `shell.js` sets `<html data-theme="light|dark">` before the page draws; dark colours go under
  `[data-theme="dark"]`, never `@media (prefers-color-scheme)`, so the choice wins over the device setting.
- Settings in one place, split into "My account" and "Company settings" (admins).
- Each role sees only what it can use, and the database enforces the same thing.
- List beside detail on wide screens; list, then detail with a back button, on phones.
- Status is never shown by color alone: always with a word.
- Buttons at least 44 pixels tall on technician screens. Single column, no sideways scrolling on phones.
- Labels always visible above fields, never placeholder-only.
- One main action per screen, in the same position each time.
- Confirm only actions that cannot be undone, name the item, and label buttons with the outcome.
- Times shown in Central time.

## Writing for the team

Plain words and short sentences in on-screen text. Tell people what to do next.
