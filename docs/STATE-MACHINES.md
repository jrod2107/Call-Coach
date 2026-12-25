# State machines and reliability audit

**Repository:** `jrod2107/Call-Coach`  
**Baseline:** `main` at `9cbeda1729e341fa4fec8a6b8a99b9d377ef7b79`  
**Audit branch:** `audit/state-machines-reliability`  
**Scope:** source-backed state machines and transitions visible in the inspected browser code, Edge Functions, and SQL migrations. This is not a live-database verification. No production requests, Supabase mutations, external HCP writes, or deployed-function tests were run.

## Executive summary

The confirmed high-impact defect fixed on this branch is in End of Day sending: the function previously set a report to `sent` even when one or more Housecall Pro note writes failed. The report then appeared locked even though its own comments describe retries. The fix only marks the report sent when every line is confirmed sent or intentionally covered. Previously sent lines remain skipped, so a subsequent invocation retries the failed lines.

Two material reliability risks remain open:
- **Concurrent EOD sends / ambiguous HCP POST outcomes:** two invocations can both observe a line as not sent and both POST its note. A timeout after HCP accepts a note but before the status PATCH can also cause a duplicate on retry. The HCP notes API integration has no idempotency key or atomic claim.
- **Jobs mirror replacement race:** jobs-sync deletes then reinserts visit rows in separate requests. Concurrent syncs can interleave, and a later failure between delete and insert can leave visits missing. There is no per-job transaction/lock in this function.

## Evidence-backed state machines

### 1. Authentication and assurance

**Implementation:** `auth.js`, `gate.js`.

| State | Meaning / evidence |
|---|---|
| unconfigured | `Auth.client()` returns null when Supabase library or URL is absent (`auth.js`). |
| signed_out | no session from `getSession()`; gate displays sign-in form. |
| signed_in_aal1 | valid session, no recent TOTP assurance; protected content with `data-code=1` is held behind code step. |
| signed_in_aal2_recent | JWT AAL2 and TOTP age not over 14 days; protected page proceeds. |
| code_required | AAL2 absent or older than 14 days; verified factor challenge required. |
| factor_not_enrolled | assurance next level is not AAL2; user is directed to Jobs setup. |
| opening | gate locks form and reads `protected_pages`. |
| open | HTML content is installed and scripts are re-created in order. |
| denied | no row/content; gate offers sign-out. |
| cached_offline | database read errors and a previously cached HTML payload exists; cached HTML is displayed. |
| signed_out_remote | `getUser()` returns 401/403; local session and gate cache are cleared. |

**Transitions (observed):**

| From | Trigger / guard | To | Notes |
|---|---|---|---|
| unconfigured | required library/config missing | denied/setup error | gate locks inputs. |
| signed_out | password sign-in succeeds | signed_in_aal1 or signed_in_aal2_recent | `proceed()` evaluates code requirement. |
| signed_out | sign-in link emits SIGNED_IN | signed_in_* | listener only while gate is in document. |
| signed_in_aal1 | protected page requires code | code_required | `D.code === '1'`. |
| code_required | no verified factor | factor_not_enrolled | setup link to Jobs. |
| code_required | challengeAndVerify succeeds | opening | reload in `auth.js`; `gate.js` calls open. |
| signed_in_* | no code required / recent code | opening | `proceed()`. |
| opening | protected_pages row exists | open | scripts run sequentially. |
| opening | DB read error + cache exists | cached_offline/open | cache is used without rechecking its stored hash. |
| opening | DB read error + no cache | opening (retryable) | `opening=false`, unlocks form, displays retry message. |
| opening | no row/html | denied | cache removed. |
| signed_in_* | getUser 401/403 | signed_out_remote | local sign-out + cache removal. |

**Invariants intended by code/docs:**
- Page visibility is not the authorization boundary; RLS and server functions are. See `CLAUDE.md`.
- Protected customer pages require recent AAL2 when configured with `data-code=1`; database policies independently enforce AAL2 for protected data.
- Only a verified TOTP factor may satisfy the code challenge.

**Reachable concerns:**
- `gate.js:coded()` catches every exception and returns `{ok:true,setUp:true}`. On a transient MFA/session lookup failure, the UI proceeds to `open()`. RLS still protects protected data, so this is a fail-open UI gate rather than proven data disclosure. Consider returning an explicit unavailable state instead.
- The offline cache is accepted solely because it contains a string `html`; stored `sha256` is not checked on read. Cached content can be stale. This is a product consistency risk, not by itself a demonstrated authorization bypass (the cache is local to a previously signed-in device).
- `gate.js` and `auth.js` duplicate assurance-age and challenge logic; behavior can drift.

### 2. Protected page opening and local cache

**Implementation:** `gate.js`.

| State | Meaning |
|---|---|
| gate_visible | sign-in UI attached. |
| authenticating | password or email-link flow in progress. |
| code_gate | code form shown. |
| loading_remote | `protected_pages` query in flight. |
| cached | offline fallback HTML displayed. |
| content_open | protected HTML/scripts installed. |
| access_denied | no readable page row. |

The `proceeded` and `opening` booleans suppress duplicate same-page progression/open calls. They are per-page JavaScript memory only; they do not coordinate separate tabs, separate devices, or separate server requests.

| From | Trigger | To |
|---|---|---|
| gate_visible | password accepted | authenticating → code_gate/loading_remote |
| gate_visible | valid email link session event | code_gate/loading_remote |
| code_gate | valid six-digit challenge | loading_remote |
| loading_remote | row returned | content_open |
| loading_remote | network error + cache | cached |
| loading_remote | network error, no cache | gate_visible/retry |
| loading_remote | no row | access_denied |

### 3. End-of-day report and line delivery

**Implementation:** `supabase/migrations/20261201000000_end_of_day_reports.sql`, `supabase/functions/eod-send/index.ts`, `supabase/functions/eod-update/index.ts`.

**Report states in schema:** `draft`, `sent`.  
**Line note states:** `not_sent`, `sent`, `failed`.  
**Update delivery states:** `hcp_note_status` and `watch_status` are operationally `not sent / failed / sent|posted` (check constraints are in the later update migration; validate against deployed schema before assuming exact allowed values).

| From | Trigger / guard | To | Side effect |
|---|---|---|---|
| absent | owner creates report | draft | unique `(user_id, work_date)`. |
| draft | owner edits | draft | RLS permits own draft only. |
| draft | line added/edited | draft | line must belong to own draft and visible job. |
| draft | send, no entries | draft | 400; no send. |
| draft | send, HCP note success | line sent | external HCP POST then service-role status PATCH. |
| draft | send, HCP error | line failed | error persisted; retryable. |
| draft | send, covered line | logically complete | no HCP note from this report. |
| draft | all lines sent/covered | sent | **fixed on audit branch**; report is locked by RLS. |
| draft | any line failed | draft | **fixed on audit branch**; failed line remains retryable. |
| sent | update request | update record created | only own sent report; immutable history intended. |
| update record | HCP or Watch failure | failed channel | retry with `update_id`. |
| update record | channel success | sent/posted | retry skips completed channel. |

**Invariants:**
- One report per staff member per work date.
- Only own report; only draft can be edited by staff.
- Report send status and delivery markers are server-owned.
- A line can only refer to a job the user may see.
- Already-sent HCP lines are skipped on retry.
- An update applies only to an already-sent report and belongs to its creator.

**Confirmed bug fixed:** before this branch, the send function unconditionally patched report status to `sent` after the line loop, regardless of `results[].ok`. A failed HCP note was recorded as `failed`, but the report was still locked by the SQL policy (`is_own_eod_draft`). The code comment promised retry behavior, but editing/re-sending a locked report was not available through normal staff workflow. The branch now computes `notesComplete = results.every(r => r.ok)` and only writes `sent` when true. Response `ok` now reflects note completion.

**Remaining invalid/reachable behavior:**
- **Concurrency:** two `eod-send` invocations can read the same line with status `not_sent`/ `failed` before either status PATCH completes, then both POST the same note to HCP. Per-request loops are sequential, but there is no database claim/lock shared across invocations.
- **Ambiguous retry:** HCP may accept a POST while the response is lost. The local line remains failed/not_sent; retry can duplicate the HCP note. This is a distributed exactly-once limitation, not fixed by the report-status change.
- **Watch duplicate:** two sends can both read `watch_posted_at = null` and post the same Customer Watch webhook before either writes the marker. A lost webhook response has the same ambiguity.
- **EOD update concurrency:** retries by `update_id` may race; both invocations can observe a channel not complete and both deliver it. New update requests also create distinct update rows; there is no client idempotency key for accidental double submit.
- **Partial note failure + Watch success:** the report remains draft while Watch may already be marked posted. A retry correctly sees the marker and skips Watch, but report and Watch lifecycle are independent.
- **Update creation is not atomic:** `eod-update` inserts history then patches the entry. If the patch fails, an orphan update record exists; retrying without its returned ID can create another update record.

### 4. Housecall Pro jobs and visit mirror

**Implementation:** `supabase/functions/jobs-sync/index.ts`, `supabase/migrations/20261208000000_job_visits.sql`.

| State | Meaning |
|---|---|
| not_mirrored | HCP job not in local `jobs`. |
| mirrored | upserted by HCP ID. |
| visits_current | local visit rows reflect last successful visit fetch. |
| visits_stale | visit fetch failed; prior rows deliberately retained. |
| visits_replacing | old rows deleted before new rows inserted. |

| From | Trigger | To | Notes |
|---|---|---|---|
| not_mirrored/mirrored | HCP job fetched | mirrored | upsert by `hcp_job_id`. |
| mirrored | visit fetch fails non-404 | visits_stale | old rows left alone. |
| mirrored | long schedule returns 404 | visits_replacing/current | fallback to one schedule-derived visit. |
| mirrored | visit fetch succeeds | visits_replacing | DELETE all job visits then POST replacement rows. |
| visits_replacing | both DB requests succeed | visits_current | not transactionally atomic. |
| visits_replacing | delete succeeds, insert fails | invalid empty/stale state | job has no visit rows until next successful sync. |

**Invariants intended:** one local visit row per HCP appointment (or one synthetic `job:<id>` row); a visit row belongs to a job; user reads inherit job visibility; only service role sync writes.

**Reachable reliability defect:** deletion and insertion are separate REST calls. A failure after DELETE leaves zero visits. Concurrent syncs can interleave delete/insert operations and leave one run's stale set as the final set. No lock, generation/version, or transaction spans the pair. The function also runs scheduled and can be manually invoked by an admin, so overlapping runs are possible. The jobs upsert itself is atomic per REST request, but the job/private/visits/profile updates are a multi-step partial-commit workflow.

### 5. Work-order email collector

**Implementation:** `supabase/functions/work-order-collect/index.ts`; migration `20261116000600_work_order_mail_collector.sql`.

| State | Meaning |
|---|---|
| unseen | message not in `work_order_mail`. |
| processing | handler currently ingesting; no durable claim state is evident in inspected handler. |
| error/retryable | logged outcome `error`, attempts below `MAX_ATTEMPTS`. |
| draft | imported work order created. |
| update | existing work order note added for follow-up. |
| duplicate/ignored | recognized duplicate or blocked sender/company. |
| terminal_error | max attempts reached and bare-draft fallback itself failed. |
| bare_draft | fallback draft saved after repeated read/ingest failure. |

| From | Trigger | To | Notes |
|---|---|---|---|
| unseen | handler called | processing | attempts = previous + 1. |
| processing | ingest success | draft/update/duplicate/ignored | log outcome. |
| processing | ingest fails, attempts below max | error/retryable | stop current mailbox loop; later run retries. |
| error/retryable | attempt reaches max | bare_draft | create minimally populated draft. |
| processing | bare_draft succeeds | bare_draft | message retained for manual review. |
| processing | bare_draft fails | terminal_error | error logged; next collector scan may still revisit depending on query/watermark logic. |

**Invariants intended:** sender allowlist and company auto-import settings gate ingestion; failed AI reading must not lose original email; attachments are best-effort and failures become notes.

**Concurrency risk:** handler reads attempts then increments only in its later log write; no unique in-flight claim or atomic increment is visible in the handler. Two overlapping collector runs can process the same message concurrently, both see the same prior attempt count, and create duplicate work orders/notes before either writes the mail log. Multi-mailbox same-send suppression is a time-window heuristic, not a uniqueness constraint across concurrent ingestion.

### 6. Stock item lifecycle

**Implementation:** `supabase/migrations/20261115000300_stock_v1.sql` and later stock migrations; `stock/index.html`.

**Persisted states:** `in_stock`, `held`, `used`, `sold`, `removed`. Purpose is separate: `keep`, `ebay`, `undecided`. Condition: `new`, `open_box`, `used`.

| From | Trigger / guard | To | Invariant |
|---|---|---|---|
| new item | insert | in_stock by default | catalog and location must exist. |
| in_stock | hold for job | held | non-empty `held_job`; hold actor/time populated by trigger. |
| held | release | in_stock | hold metadata cleared by trigger. |
| held | use | used | used job/date required by trigger. |
| in_stock | sell | sold | sale fields expected by trigger/UI; validate exact guard below. |
| in_stock/held | remove | removed | restricted by role/trigger. |

The schema check permits all five statuses, but the full trigger body and UI transitions should be revalidated before treating every pair as permitted. Technician guard explicitly limits technicians to hold/release/move/use and rejects status changes outside `in_stock`, `held`, `used`; office/stock roles have broader update rights. No concurrency test or live database constraint test was run.

## Prioritized issues and grouped fixes

### P0/P1 — EOD exactly-once delivery and concurrency (open)
- Add a durable per-line delivery claim/state with atomic compare-and-set or a database RPC/transaction.
- Use an idempotency key accepted by the downstream API if available; otherwise explicitly model ambiguous delivery and require reconciliation rather than claiming exactly-once.
- Apply the same pattern to Customer Watch and EOD update channels.
- Add concurrent invocation tests and crash-after-remote-acceptance tests.

### P1 — Jobs visit replacement atomicity (open)
- Move per-job replacement into one Postgres RPC transaction (delete + insert) or generation-based staging/swap.
- Ensure concurrent syncs cannot overwrite newer visit snapshots with older results (source updated timestamp/version or advisory lock).
- Test failure between delete/insert and overlapping sync generations.

### P1 — Mail collector idempotency / claim (open)
- Add unique message identity and an atomic claim/lease with attempt increment.
- Make work-order creation and mail outcome association transactional, or persist a stable source message key on the work order with a unique constraint.
- Test overlapping scheduled/manual runs and multi-mailbox duplicates.

### P2 — MFA UI fail-open and cache freshness (open)
- Distinguish assurance lookup failure from verified AAL2; fail closed in UI when code is required and assurance cannot be checked.
- Validate cache hash/version and define offline expiration/revocation behavior.
- Consolidate duplicate MFA age/challenge implementation.

## Changes made on this branch

- `supabase/functions/eod-send/index.ts`: report becomes `sent` only when all lines return success (including intentionally covered lines); partial failures leave it draft and retryable. Response `ok` reflects note completion.
- The function header documents the unavoidable ambiguous external POST window.

## Verification status

- Source evidence inspected from the baseline tree and files listed above.
- No local checkout, Deno runtime, Supabase test project, HCP sandbox, or webhook sandbox was available through the connected repository interface.
- The change has **not** been executed against a database or HCP. Regression test coverage is still required before merge.
- Re-audit the state tables whenever a transition, constraint, trigger, policy, or external side effect changes.
