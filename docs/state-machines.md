# State-machine inventory and reliability audit

**Baseline:** `main` at tree `9cbeda1729e341fa4fec8a6b8a99b9d377ef7b79` (2026-12-25).  
**Scope:** reachable application and database state machines identified from the checked-in browser code, Edge Functions, and migrations. This is a source-level audit; no production database, HCP, mail provider, or webhook was exercised.  
**Status:** initial audit. Findings below distinguish proven code paths from risks requiring runtime confirmation.

## Model and evidence rules

- A state is a persisted value or a meaningful combination of fields that changes which operations are allowed.
- A transition is reachable only when an application path, function, trigger, or database policy can cause it.
- “Invalid” means either contradicting a stated invariant or producing a terminal/ambiguous state from which the intended operation cannot reliably complete.
- External side effects (Housecall Pro notes, email/webhook delivery) are not atomic with Supabase writes. A timeout can occur after the external system accepted a request but before the app recorded success.

## 1. Authentication and protected-page gate

**Evidence:** `auth.js` (`session`, `profile`, `assurance`, `verify`); `gate.js` (`proceed`, `coded`, `askCode`, `open`); `supabase/migrations/20261119000700_protected_pages.sql`; role/access migrations.

### States

| State | Meaning |
|---|---|
| signed_out | No local Supabase session |
| signed_in_unverified | Session exists, user/profile not yet confirmed |
| pending | Profile missing or role is pending |
| signed_in_aal1 | Signed in, no currently accepted TOTP assurance |
| signed_in_aal2 | Signed in with current AAL2 claim |
| code_expired | AAL2 token whose TOTP timestamp is older than 14 days |
| loading_protected_page | Gate has passed; protected row is being read |
| page_open | Protected HTML is injected and scripts are replayed |
| denied | No readable protected-page row |
| offline_cached | Database read failed and a cached HTML document exists |

### Transitions

| From | Event / guard | To | Evidence |
|---|---|---|---|
| signed_out | password sign-in succeeds | signed_in_unverified | gate.js submit handler |
| signed_out | magic-link callback emits SIGNED_IN | signed_in_unverified | gate.js auth state listener |
| signed_in_unverified | profile/AAL checks pass, no code required | loading_protected_page | gate.js proceed |
| signed_in_unverified | code required and current AAL2 absent/expired | signed_in_aal1 / code_expired | gate.js coded |
| signed_in_aal1 | verified TOTP succeeds | loading_protected_page | gate.js askCode; auth.js verify |
| loading_protected_page | RLS returns row | page_open | gate.js open/show |
| loading_protected_page | RLS returns no row | denied | gate.js open |
| loading_protected_page | request fails and cached HTML exists | offline_cached then page_open | gate.js open |
| any signed-in state | local sign-out | signed_out after reload | auth.js signOut; gate.js AppShellSignOut |

### Invariants and reachable violations

- **Security invariant:** UI role checks are convenience only; RLS and server-function role checks must enforce access. `CLAUDE.md` states this explicitly.
- **Violation/risk:** `gate.js:coded()` returns `{ok:true,setUp:true}` on *any* exception. This can cause the UI to proceed to the protected-page request when the AAL check fails. The database RLS still decides whether content is returned, so this is not by itself a confirmed data disclosure. It is a fail-open UI state and must not be copied into server authorization.
- **Violation/risk:** `gate.js` falls back to cached protected HTML after a database read error without revalidating the current user's authorization against that row. A signed-in device can therefore render previously cached content during an authorization/database outage. This is reachable on a network/database error; whether it exposes data after a role revocation depends on the device cache and revocation timing. Treat as a security-sensitive stale-authorization path.
- **Race:** `proceeded` and `opening` are per-page booleans, preventing duplicate work only inside one page instance. They do not coordinate multiple tabs/devices.
- **Inconsistent expiry:** `auth.js:assurance()` locally downgrades AAL2 after 14 days using token `amr` timestamps. `gate.js:coded()` repeats this check. Database RLS uses `is_aal2()`; confirm whether its implementation also enforces the 14-day age. A token may remain AAL2 until refresh if the server-side policy only checks the claim.

## 2. End-of-day report and external delivery

**Evidence:** `supabase/migrations/20261201000000_end_of_day_reports.sql`; `supabase/functions/eod-send/index.ts`; `supabase/functions/eod-update/index.ts`.

### Report states

| State | Meaning |
|---|---|
| absent | No report for this user/date |
| draft | Editable report |
| sent | Report locked by the send function |
| sent_with_failures | Not represented as a database state today; this is an implicit real-world condition when one or more downstream sends fail |

### Report transition table (implemented)

| From | Event / guard | To | Side effect |
|---|---|---|---|
| absent | owner inserts report | draft | Unique(user_id, work_date) prevents two rows |
| draft | owner edits report/entries | draft | RLS permits own draft only |
| draft | eod-send validates ownership, AAL2 and nonempty entries | sent | Sends HCP notes; posts Customer Watch; marks report sent |
| sent | eod-send called again | sent | Entry notes already marked sent are skipped; failed notes retried; Customer Watch guarded by watch_posted_at |
| sent | eod-update creates update | sent | Appends update history and changes current entry summary |

### Entry delivery states

| State | Meaning | Transitions |
|---|---|---|
| not_sent | HCP note not recorded as delivered | send attempt -> sent or failed |
| failed | HCP call failed or response was ambiguous | retry -> sent or failed |
| sent | HCP call returned success and DB status write succeeded | terminal for original note; later changes use eod_job_updates |

### Update delivery states

| State | Meaning |
|---|---|
| implicit pending | New update row has neither successful HCP nor Watch status |
| hcp_note_status=failed | HCP delivery returned an error |
| hcp_note_status=sent | HCP call returned success and status was persisted |
| watch_status=failed | webhook unavailable or returned error |
| watch_status=posted | webhook returned success and status was persisted |

The update state is a product of two independent delivery dimensions; the migration's check constraints and function code should be treated as the source of allowed values.

### Invariants

1. One report per user and work date.
2. Only owner edits a draft; report ownership/date cannot be changed by ordinary users.
3. Each job appears once per report.
4. A sent report is immutable through normal user-facing draft editing.
5. A successful HCP note must not be sent again on retry.
6. A failed or ambiguous side effect must remain retryable without duplicating an already accepted external action.
7. The report must not be represented as fully sent while required note deliveries remain unsuccessful.

### Confirmed bug EOD-1 — report is locked even when required HCP notes failed (high)

**Evidence:** `eod-send/index.ts`: each failed HCP note is persisted as `hcp_note_status: "failed"` and added to `results` with `ok:false`; immediately afterward, the function unconditionally patches `eod_reports.status="sent"` (unless already sent). The response can therefore be `ok:false` while the report is persisted as `sent`. The schema/policies define `sent` as the locked state. This is an invalid composite state reachable whenever an HCP note fails or the job cannot be read.

**Impact:** technician's report is locked despite incomplete required work; the UI may treat it as finished, leaving failed HCP notes dependent on an operator knowing to retry the function.

**Fix grouped in issue:** derive report completion from delivery results. Do not lock the report while required notes are failed; retain per-entry sent markers so retries skip successful notes. Customer Watch delivery remains separately tracked and must not be conflated with HCP note completion.

### Confirmed concurrency/retry risks EOD-2 — duplicate external side effects (high)

**Evidence:** `eod-send/index.ts` reads `hcp_note_status`, performs the HCP POST, then patches status to sent. Two concurrent requests can both read `not_sent`/ `failed`, both POST, and both mark sent. There is no claim/lease, compare-and-set, unique delivery key, or transaction spanning HCP and Supabase. Similarly, two concurrent sends can both read a null `watch_posted_at` and post the same Customer Watch message.

**Evidence:** `eod-update/index.ts` creates a new `eod_job_updates` row before external delivery. A retry with `update_id` is safe with respect to the same row, but a client retry that repeats the original `entry_id` payload creates a second update row. No idempotency key is accepted or uniqueness constraint ties a client operation to one update.

**Impact:** duplicate HCP notes, duplicate team messages, and duplicate update history/current-state writes under double-click, network retry, or concurrent tabs.

**Fix grouped in issue:** require client idempotency keys for update creation and persist them under a unique constraint; introduce a durable delivery-attempt/claim state with lease expiry and attempt IDs. For external endpoints that lack idempotency support, explicitly document the unavoidable ambiguous-timeout window and reconcile before automatic retry.

## 3. Housecall Pro job mirror and visit synchronization

**Evidence:** `supabase/functions/jobs-sync/index.ts`; `supabase/migrations/20261208000000_job_visits.sql`.

### States

| Entity | States / values |
|---|---|
| Job mirror | absent; present/current; present/stale (implicit via `synced_at`) |
| Visit mirror | absent; present/current; present/stale; refresh-in-progress (implicit) |
| Sync run | unauthorized; fetching; persisting jobs/private data; refreshing visits; linking staff; completed; failed; capped |

### Transitions

| From | Event | To | Evidence |
|---|---|---|---|
| sync idle | scheduled token or admin authorization accepted | fetching | jobs-sync request guard |
| fetching | HCP page succeeds | fetching / persisting | paginated loop |
| fetching | HCP request fails | failed | catch returns 502 |
| persisting | jobs upsert succeeds | refreshing visits | chunked upsert |
| refreshing visits | visit lookup returns null | retain old visit rows for that job | visitsOf null contract |
| refreshing visits | visit lookup succeeds | delete old rows, then insert replacement rows | DELETE followed by POST |
| refreshing visits | delete/insert fails | failed, potentially partial mirror | outer catch |
| linking staff | profile link patches complete | completed | final loop and sync summary |
| any fetching run | page cap reached | capped completion | MAX_PAGES |

### Invariants

- HCP remains read-only from this sync.
- A job's private contact data is separate from the general job mirror.
- If visit retrieval fails, existing visit rows should remain intact.
- For a job whose visit retrieval succeeds, the visit set should be replaced as one atomic snapshot.
- Concurrent sync runs should not interleave partial snapshots.

### Confirmed failure mode JOBS-1 — visit replacement is not atomic (high)

**Evidence:** `jobs-sync/index.ts` deletes all `job_visits` rows for a job group, then separately POSTs replacement rows. A failure after DELETE and before POST leaves the job with zero visits. The function returns 500, but the destructive intermediate state is already committed. A retry may repair it, but until then schedules and technician visibility can be wrong.

**Concurrency extension:** overlapping sync runs can interleave delete/insert phases. One run may delete rows inserted by another run or insert an older HCP snapshot after a newer one. There is no per-job lock, sync generation, transaction/RPC, or stale-run rejection in this function.

**Fix grouped in issue:** stage rows under a generation/run ID and atomically swap per-job snapshots in one database function/transaction; serialize or reject stale overlapping sync runs.

## 4. Stock / physical inventory

**Evidence:** `supabase/migrations/20261115000300_stock_v1.sql` and subsequent stock/label/parts migrations; `stock/index.html`.

### States

Physical item `stock_items.status`: `in_stock`, `held`, `used`, `sold`, `removed`. Purpose: `keep`, `ebay`, `undecided`. Condition: `new`, `open_box`, `used`.

### Invariants

- `held` requires a nonblank `held_job`.
- A held part is unavailable for another job.
- A used part records its job/date; release clears hold metadata.
- `available = in_stock`; `on_hand = in_stock + held`; restock need is `max(0, min_qty - (available + on_order))`.
- Tech users may hold/release/move/use items, but may not change catalog identity, cost, vendor, or sale pricing (trigger guard).

### Transition table

| From | Event | To | Notes |
|---|---|---|---|
| new item | receive/add | in_stock | catalog row must exist |
| in_stock | hold for job | held | job number required |
| held | release | in_stock | clears held fields |
| held | consume on job | used | records used job/date |
| in_stock | mark sold | sold | office/stock role path |
| in_stock / held | remove | removed | admin/office workflow; verify trigger restrictions |
| held | change held job | held | refreshes hold metadata |

**Audit caveat:** trigger body continues beyond the retrieved excerpt and later migrations add behavior; confirm every terminal transition against the complete live migration chain before changing inventory logic. This document records the schema-backed states, not an assertion that every pairwise transition is accepted.

## 5. Work-order email collection

**Evidence:** `supabase/functions/work-order-collect/index.ts`; migration `20261116000600_work_order_mail_collector.sql`.

### Mail processing states

| State | Meaning |
|---|---|
| unseen | message has no work_order_mail log |
| error (attempts 1..MAX_ATTEMPTS-1) | reader/ingest failed; eligible for retry |
| draft | successfully imported as a work-order draft |
| update | matched existing work order and note appended |
| duplicate | same work order already exists |
| ignored | sender/company is not eligible or follow-up is irrelevant |
| bare draft | after retry ceiling, save source email and attachments with manual-review warning |

### Transition table

| From | Event | To |
|---|---|---|
| unseen | ingest succeeds | draft / update / duplicate / ignored |
| unseen or error | ingest fails before retry ceiling | error; stop current mailbox loop |
| error | later run retries | draft / update / duplicate / ignored / error |
| error at retry ceiling | AI/ingest fails again | bare draft, or error if fallback fails |
| any processed mail | next scan sees non-error or attempts at ceiling | skipped |

### Invariants and risks

- A company with auto-import disabled must not be opened/imported.
- Repeated delivery of the same email must not create multiple work orders.
- Reader failure must preserve the original email as a manual-review draft after the retry ceiling.
- Watermarks must not advance past an email that has not been durably handled.

**Concurrency risk MAIL-1:** `handle()` reads prior attempts, then ingests, then logs the message. Concurrent collector invocations can both observe the same prior attempt count and both create drafts before either writes `work_order_mail`. Cross-mailbox duplicate detection happens after matching an existing work order and is not an atomic uniqueness guard. This is a reachable duplicate-import race if scheduled and manual runs overlap or two scheduler invocations overlap. Confirm database uniqueness constraints on `work_order_mail.message_id` and work-order source references in the full migration chain before selecting the fix.

**Watermark risk:** the Google loop advances the mailbox watermark after processing each message; a message that returns `false` stops the loop, but the watermark is still set to the latest earlier processed timestamp. Verify ordering and equal-timestamp pagination behavior to ensure no message is skipped at page boundaries.

## 6. Scheduling, intake, and route suggestions

**Evidence:** `intake/schedule.js`, `intake/route.js`, `intake/points.js`, `schedule/suggest.js`, `supabase/functions/hcp-schedule/index.ts`.

### Identified implicit states

- Schedule data: unloaded, loading, loaded, stale, failed.
- Route proposal: absent, calculating, proposed, rejected/invalidated, accepted locally (suggestion only; not written to HCP).
- Intake booking: incomplete, validated, availability selected, booking submitted, confirmed/failed (actual transition details depend on page-specific HCP save code).
- Cache: absent, fresh, expired, refresh-in-progress.

### Invariants to preserve

- Route suggestions must not change HCP schedules.
- Stops remain in their AM/PM half; pinned stops retain their place/time; calendar blocks are walls.
- Each stop must satisfy the customer's arrival window, not merely the one-hour calendar block.
- When `crewTogether` is false, a two-tech job is pinned in both routes.
- All times are Central time.

**Audit limitation:** this initial pass identifies the state families and authoritative business invariants from `CLAUDE.md`; it does not yet claim a complete transition table for every intake/schedule widget. Those require line-by-line inspection of each page's save, retry, and cache handlers and integration tests against HCP.

## 7. Priority issue groups

| Priority | Issue | Confirmed/reachable defect | Recommended grouped fix |
|---|---|---|---|
| P1 | EOD-1 | Report marked sent despite failed HCP notes | Completion state derived from required deliveries; preserve retryability |
| P1 | EOD-2 | Concurrent sends can duplicate HCP notes and Watch posts; repeated update create can duplicate history | Idempotency keys, atomic claim/lease, delivery ledger, reconciliation |
| P1 | JOBS-1 | Visit rows deleted before replacement insert; failed/interleaved sync can leave missing or stale visits | Atomic snapshot swap and stale-run protection |
| P1 | MAIL-1 | Concurrent collectors can import same email more than once | Unique message identity + atomic claim/upsert; lock mailbox watermark |
| P2 | AUTH-1 | Cached protected HTML may render after a DB authorization/read failure | Do not use stale cached private HTML without a current server authorization proof |
| P2 | AUTH-2 | AAL check exception is treated as UI success | Fail closed in UI; verify server/RLS remains authoritative; align 14-day policy |
| P2 | SCHED-1 | Full route/intake transition graph not yet exhaustively evidenced | Complete page-level transition audit and deterministic route tests |

## 8. Regression-test plan

The repository currently has focused tests under `ops/tests`, but the checked-in evidence retrieved for this audit does not demonstrate automated coverage of the races above. Add tests at the layer that owns the invariant:

1. **EOD completion:** fake HCP returning one success and one failure; assert report is not finalized, successful entry remains sent, failed entry remains retryable.
2. **EOD concurrency:** launch two send requests against the same report with a barrier before HCP POST; assert one logical delivery per entry and one Watch event.
3. **Update idempotency:** submit the same client operation twice (including concurrent requests); assert one update row and one current-entry mutation.
4. **Visit snapshot:** inject failure between staging and swap; assert old visit snapshot remains visible. Run two sync generations out of order; older generation must not overwrite newer.
5. **Mail collector:** invoke two collectors on the same message concurrently; assert exactly one work order and one canonical message log.
6. **Auth cache:** revoke role/session, make protected-page fetch fail, and assert cached private HTML is not rendered.
7. **AAL failure:** reject assurance lookup and assert gate remains closed until server confirms access.

Do not treat source-text assertions as substitutes for concurrency tests. Use a disposable Supabase project and stub HCP/mail/webhook endpoints; do not run destructive or mutating tests against production.

## 9. Evidence not yet established

- No production database was queried; migration history is the schema evidence.
- No live HCP, email, or Customer Watch calls were made.
- No concurrent requests were executed; race findings are proven from interleavable read/side-effect/write sequences, not from a production incident.
- No regression test suite was run in this environment.
- The scheduling/intake section is an initial inventory, not an exhaustive state graph.
- Do not deploy migrations or Edge Functions to production without explicit approval.
