# Application state machines

> Audit baseline: `main` at `9cbeda1729e341fa4fec8a6b8a99b9d377ef7b79` (2026-12-25).
> Scope: state encoded in database constraints/triggers/RLS, server functions, and client workflows. This document records code-reachable behavior, not merely intended behavior.
> Status: initial audit completed; confirmed defects are tracked in GitHub issues #49–#51. No production deployment or database mutation was performed.

## How to read this document

- **Confirmed** means the transition is directly supported by current code and can be reached through an ordinary request or a failure/interleaving.
- **Risk / unproven** means a plausible issue requiring a targeted runtime/database test before calling it a bug.
- External APIs (Housecall Pro, Gmail, Google) cannot participate in a Supabase transaction. A database flag written after an external side effect does not, by itself, make that side effect exactly-once.
- Line references refer to the audited `main` baseline above; line numbers may move as fixes land.

## Highest-impact confirmed defects

| Priority | Area | Reachable invalid behavior | Evidence | Issue |
|---|---|---|---|---|
| P1 | End-of-Day send | Two concurrent/retried sends can create duplicate HCP notes and duplicate Customer Watch posts | `eod-send/index.ts`: note status is read at 148–150; HCP POST occurs in `hcpNote` at 68–78; status is persisted at 169–171. Report status is set only after the note loop at 175. Customer Watch is checked at 178–180, POSTed at 197, and marked afterward at 200–203. | [#49](https://github.com/jrod2107/Call-Coach/issues/49) |
| P1 | Job visit sync | A failed replacement insert after DELETE loses the previous visit set; concurrent syncs can interleave replacement operations | `jobs-sync/index.ts` lines 225–245: fetch replacement, DELETE old rows at 244, POST replacement at 245. These are separate REST requests, not one transaction. | [#50](https://github.com/jrod2107/Call-Coach/issues/50) |
| P1 | Stock intake | A technician can insert stock directly; each inserted item decrements on-order count, so duplicate/retried creation can distort inventory | `20261115000300_stock_v1.sql`: INSERT policy grants tech at 95; guard stamps insertor but only restricts technician changes in UPDATE branch (105–123); insert trigger decrements `stock_plan.on_order` (155–163). | [#51](https://github.com/jrod2107/Call-Coach/issues/51) |

## 1. End-of-Day report

### State model

There are two related state machines: report lifecycle and per-job HCP note delivery. Customer Watch delivery is a third independent side-effect state.

**Report states**
- `draft`: owner may edit; one report per `(user_id, work_date)`.
- `sent`: intended immutable/locked report; service function sets status and timestamp.
- No explicit `sending` or lease state exists.

**Entry note states**
- `not_sent`: default; eligible for HCP note attempt.
- `failed`: HCP request returned an error; eligible for another attempt.
- `sent`: HCP request returned success and DB status was saved.
- `covered` is an entry outcome, not an HCP note status; it skips the HCP note.

**Customer Watch states (implicit)**
- Pending: `watch_posted_at IS NULL AND watch_error IS NULL`.
- Failed/pending retry: `watch_posted_at IS NULL AND watch_error IS NOT NULL`.
- Posted: `watch_posted_at IS NOT NULL`.
- No in-progress claim exists.

### Invariants intended by schema/code

1. One report per technician per Central work date (unique `user_id, work_date`).
2. Only the owner edits a draft; clients cannot directly set report status, sent timestamp, or HCP delivery fields (column grants).
3. Every entry belongs to one report and one job; one entry per job/report.
4. A `covered` outcome iff `covered_by` is non-null; covered technician must be another technician assigned to the job.
5. A successfully delivered note should not be sent again.
6. A report should not be sent until it contains at least one entry.
7. Customer Watch should be posted at most once.

Items 5 and 7 are **not enforced under concurrency** by the current implementation.

### Transition table

| From | Trigger | To | Guard / side effect | Assessment |
|---|---|---|---|---|
| absent | owner creates report | draft | unique owner/date; RLS requires own user and allowed role | Enforced |
| draft | owner edits report/entries | draft | own draft predicate; entry job visibility | Enforced for normal user writes |
| draft | owner sends | sent | function reads owner report, entries, visible jobs; sends HCP notes; then patches report | Normal path |
| sent | owner edits | — | own-draft RLS predicate false | Rejected |
| sent | send retry | sent | already-sent notes skipped; report status not reset | Intended idempotence, incomplete under races |
| not_sent / failed | HCP POST success | sent | status patch follows external POST | Race: duplicate POST possible |
| not_sent / failed | HCP POST error | failed | error persisted | Retryable |
| any | outcome covered | no note attempt | skips HCP POST | Valid only if lead/coverage rules remain consistent |
| Watch pending | webhook returns success | posted | timestamp patched after POST | Race: duplicate webhook possible |
| Watch pending | webhook error/missing | pending/error | error recorded, can retry | Retryable; ambiguous timeout may duplicate |

### Invalid reachable transitions

**Confirmed: duplicate note delivery.** Two requests can both read an entry as `not_sent` (or `failed`), both pass the check at line 150, and both POST before either patches the row. This is a classic check-then-act race. A network timeout after remote acceptance is also ambiguous: the function may record failure or return 500 while HCP already accepted the note; retry can duplicate it.

**Confirmed: duplicate Customer Watch post.** Two requests can both observe a null `watch_posted_at`, both POST the webhook, then both write the timestamp. A timeout after webhook acceptance has the same ambiguity.

**Retry semantics:** the current status marker is written after the side effect. Retrying after a process crash between remote acceptance and DB update repeats the side effect. A claim/lease reduces concurrent duplicates but cannot guarantee exactly-once delivery unless the receiver supports idempotency keys or a reconciliation strategy is available.

### Fix requirements / regression tests

Tracked in [#49](https://github.com/jrod2107/Call-Coach/issues/49).
- Add an atomic DB claim per entry and a report-level claim for Customer Watch, with owner token, expiry, and safe stale-claim recovery.
- Persist attempt state before external calls; distinguish definite rejection from ambiguous delivery.
- If HCP/webhook supports idempotency keys, use stable IDs derived from report/entry. Otherwise document at-least-once semantics and add reconciliation for ambiguous attempts.
- Tests: two concurrent requests held at a barrier after initial read; crash after remote success before DB update; definite remote failure; stale lease recovery; report already sent; covered entry; webhook timeout after acceptance.

## 2. Housecall Pro job and visit synchronization

### State model

**Job mirror**
- Missing: no local job row.
- Present: row keyed by `hcp_job_id`; upsert refreshes current mapped fields.
- Private details: separate `job_private` row keyed by `job_id`.

**Visit set per job**
- Current set: zero or more `job_visits` rows.
- Refresh in progress: implicit only; there is no generation, lock, staging table, or atomic replacement state.
- Failed read: `visitsOf()` returns null and the old visit set is intentionally retained.
- Successful empty read: job is put in `done`, old rows are deleted, and no replacement rows are inserted. This is a reachable empty set.

### Invariants intended

1. `jobs.hcp_job_id` identifies one local job.
2. `job_visits.job_id` references an existing job.
3. A successful visit refresh replaces the entire visit set for that job.
4. A failed HCP visit fetch must preserve the old visit set.
5. Readers should see either the old complete visit set or the new complete visit set, never a partial set.
6. Older sync work must not overwrite newer sync results.

The code implements #1–#4 partially; #5 and #6 are not protected.

### Transition table

| From | Trigger | To | Guard / side effect | Assessment |
|---|---|---|---|---|
| missing job | sync upsert | present | conflict on HCP job ID | Normal |
| present job | sync upsert | present | merge duplicate | Normal |
| existing visits | HCP visit read fails | existing visits | null result skips deletion | Preserved |
| existing visits | HCP visit read succeeds | replacement set | DELETE then separate POST | Non-atomic |
| existing visits | read succeeds with empty list | empty set | DELETE, no POST | Reachable; may be valid if HCP confirms no appointments |
| old set | delete succeeds, insert fails | empty/partial set | two REST calls | Confirmed data-loss path |
| newer sync completes | older sync completes later | older set can win | no generation/monotonic guard | Concurrency risk confirmed by operation ordering |

### Invalid reachable transitions

**Confirmed: loss of last known good visit data.** The delete at line 244 commits independently of the upsert at line 245. If the latter returns an error, the outer catch returns 500 but does not restore deleted rows.

**Confirmed: overlapping replacement race.** Two sync requests can each fetch different snapshots. Their DELETE and POST operations can interleave. There is no per-job lock or generation check, so a slower older fetch can replace a newer set.

### Fix requirements / regression tests

Tracked in [#50](https://github.com/jrod2107/Call-Coach/issues/50).
- Replace visits using a single Postgres RPC transaction (delete + insert in one transaction).
- Include a sync generation or source-updated timestamp and reject stale generations.
- Keep failed reads distinct from valid empty results; validate HCP response completeness before replacement.
- Tests: force insert failure after staged replacement; interleave older/newer sync generations; successful empty response; failed fetch; duplicate appointment IDs; partial pagination failure.

## 3. Stock / inventory

### State model

**Physical stock item status** (declared in `stock/index.html`):
- `in_stock`: available for use.
- `held`: reserved for a job; requires `held_job`; stamps holder and time.
- `used`: consumed on a job; requires `used_job`; stamps used date.
- `sold`: sold; stamps sold date.
- `removed`: removed from inventory.

The UI's active set is `in_stock` and `held`; held stock is not available. On-hand is `in_stock + held`; available is `in_stock`.

**Restock plan**
- `on_order >= 0`; receipt of a stock item decrements it when part number and location match and count is positive.

### Invariants intended

1. A held item has a nonblank job number and holder/time metadata.
2. A non-held item has no hold metadata.
3. A used item has a nonblank job number and used date.
4. A non-used item has no used-job/date metadata.
5. Technician updates cannot alter part identity, cost, vendor, eBay, or sold fields; technicians can only hold, release, move, and use stock.
6. Every item insert decrements at most one matching on-order unit.
7. Duplicate receipt submissions must not create duplicate physical stock or decrement the plan more than once.

The guard enforces several metadata invariants but does not enforce #6/#7.

### Transition table

| From | Trigger | To | Guard / side effect | Assessment |
|---|---|---|---|---|
| absent | insert item | in_stock/held/etc. | INSERT policy permits csr/admin/tech/stock; guard stamps creator | Technician can insert; no receipt identity |
| in_stock | hold for job | held | nonblank held_job; holder/time stamped | Enforced |
| held | change held job | held | holder/time restamped | Enforced |
| held | release | in_stock | hold metadata cleared | Enforced |
| in_stock/held | use | used | nonblank used_job; used_on defaulted | Enforced |
| active | sell/remove | sold/removed | role rules/UI; sold date defaulted | Check DB guard and grants |
| any insert | matching on-order plan | same status | trigger decrements on_order by one | Non-idempotent insert side effect |

### Invalid reachable transitions

**Confirmed: technician can create stock rows.** The INSERT policy explicitly includes tech. The trigger's technician restriction is in the UPDATE branch only; INSERT stamps the actor but does not reject technician-created stock or validate it as a supplier receipt.

**Confirmed: retry can double-count receipt.** Each new stock row fires the after-insert trigger and decrements `on_order` by one. There is no external receipt ID or idempotency constraint. Repeating an insert creates a second physical item and applies another decrement. The database may correctly reflect two items if two distinct units arrived, but it cannot distinguish a retry of one receipt from a second unit.

### Fix requirements / regression tests

Tracked in [#51](https://github.com/jrod2107/Call-Coach/issues/51).
- Define which roles may create physical inventory and which transition represents receiving a supplier order.
- Require a stable receipt/source idempotency key with a unique constraint.
- Apply stock creation and on-order decrement atomically from one receipt operation.
- Tests: technician insert denied (if policy decision is office-only); authorized receipt succeeds; duplicate receipt key has no second effect; two distinct receipts both apply; on_order never negative; held/used metadata invariants.

## 4. Work-order email collection

### State model

The collector persists one row per source email in `work_order_mail` and uses a watermark per mailbox/source.

Observed outcomes include:
- `error`: read/import failed; attempts increment.
- `draft`: work-order draft created (including a failsafe draft after repeated reader failures).
- Additional outcomes and exact attempt threshold should be confirmed against the full collector implementation before extending this table.

### Invariants intended

1. Only allowlisted general senders or auto-import-enabled companies are opened.
2. An email that cannot be read three times is retained as a minimally populated draft.
3. Watermark must not advance past an unpersisted message.
4. A processed source email should not create duplicate work-order drafts on retry.
5. AI-reader outage must be visible in run status.
6. Attachments should remain associated with the created draft.

### Transition table

| From | Trigger | To | Expected behavior |
|---|---|---|---|
| unseen | sender/company rejected | unseen/not opened | No message body read |
| unseen | eligible message discovered | pending tracking row | Track source ID and attempts |
| pending/error | reader fails, attempts below threshold | error | Record attempt; do not advance past message |
| error at threshold | failsafe path | draft | Save source context and attachment; advance only after persistence |
| pending | reader succeeds and identifies work order | draft | Save extracted details |
| draft | next collector run sees same source ID | draft | No second work order |
| any | run has reader outage | run problem | Report not-ok |

Existing test `ops/tests/work-order-collect.e2e.mjs` verifies reader-down attempts 1/2, failsafe draft on 3, watermark movement, repeat-run no duplicate, and healthy extraction. It does not exercise two concurrent collector invocations or a crash between draft creation and mail outcome persistence. Those remain high-value tests.

## 5. Scheduling and event expansion

### State model

- Event cache: absent, fresh (within five minutes), expired, or failed refresh.
- Schedule response: loaded job list + event list; recurrence expansion may be supported or unsupported.
- HCP pagination: complete, capped at ten pages, or failed.

### Invariants intended

1. Only staff roles `csr/admin` with AAL2 may call the function.
2. Event cache entries are only reused within TTL.
3. Unsupported recurrence rules must be reported rather than silently treated as complete.
4. Incomplete pagination must be surfaced to the caller.
5. A failed page must not be represented as a complete result.

### Transition table

| From | Trigger | To | Assessment |
|---|---|---|---|
| no cache | HCP events list success | fresh cache | Normal |
| fresh cache | request | fresh cache reused | Normal |
| expired cache | HCP refresh success | fresh cache | Normal |
| expired cache | HCP refresh failure | no fresh cache; error result | Caller must surface |
| HCP list | page count exceeds max | capped | Partial result; must be visible |
| recurrence supported | expand in range | expanded events | Normal |
| recurrence unsupported | parse/expand | unsupported count/result | Verify UI warning is preserved |

**Concurrency note:** concurrent cache misses can both fetch the entire events list. This is redundant work, not yet a confirmed correctness bug. A failed refresh must not poison a previously valid cache; current code only assigns cache on status 200.

## 6. Authentication / role and second-factor state

### State model

- Session absent / present.
- Profile absent / pending / active role.
- AAL1 (password/session only) / AAL2 (six-digit second factor).
- Page-level `allowed()` is a UI gate; database RLS and each Edge Function are the authoritative gates.

### Invariants

1. Sensitive job, customer, intake, transcript, and work-order data require AAL2 where specified.
2. Server functions independently validate caller identity and role.
3. UI hiding is not authorization.
4. Pending accounts cannot access operational data.
5. Privileged flags (manager, parts lead, senior, lead tech) cannot be self-assigned by ordinary users.

### Transition table

| From | Trigger | To | Expected behavior |
|---|---|---|---|
| signed out | valid sign in | session + profile | Determine role |
| AAL1 | valid six-digit code | AAL2 | Sensitive access becomes eligible |
| AAL1 | sensitive request | unchanged | Denied |
| AAL2 + allowed role | sensitive request | unchanged | Allowed by RLS/function |
| any session | sign out/expiry | signed out | Clear access |
| pending role | page request | pending/denied | Deny operational access |

The repository's own architecture note identifies page-specific role checks as a known drift risk. A systematic role-matrix test across every page and Edge Function is still needed; this audit has not claimed that every route is covered.

## Cross-cutting concurrency and retry test plan

Run these against an isolated Supabase test project or transaction-mocked harness, never production:

1. **Double submit:** two requests start together and pause after their initial DB read; release both and count external effects.
2. **Crash window:** simulate external service acceptance followed by process termination before DB status persistence; retry and verify documented idempotency behavior.
3. **Partial write:** fail the second phase of every multi-request state transition; verify old state is retained or transaction rolls back.
4. **Out-of-order completion:** start generation N, start N+1, complete N+1 first, then N; assert N cannot overwrite N+1.
5. **Duplicate delivery:** replay identical source IDs, receipt IDs, report IDs, and webhook jobs.
6. **Lease expiry:** hold a claim beyond TTL; verify exactly one recovery worker takes ownership.
7. **Role matrix:** signed out, pending, tech, stock, csr, manager, parts lead, senior tech, admin; test both direct REST and Edge Function paths.
8. **State constraints:** attempt every invalid enum/metadata combination directly against Postgres, not only through the UI.

## Audit limitations / not yet established

- No live Supabase writes, security-advisor run, or production Edge Function deployment was performed.
- The repository was read through GitHub and the fixes are being isolated on an audit branch; runtime tests have not been executed in a checked-out environment.
- Work-order collector concurrency, page-level auth drift, every stock status transition, and every scheduling partial-pagination path need targeted tests before being promoted to confirmed defects.
- A DB claim alone cannot guarantee exactly-once behavior with an external API that does not honor idempotency keys.
- Keep this file updated in the same change as every state transition, constraint, RPC, retry policy, or new external side effect.
