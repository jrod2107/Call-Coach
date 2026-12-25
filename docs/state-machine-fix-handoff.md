# Implementation handoff: state-machine reliability fixes

## Assignment

Implement the confirmed state-machine reliability fixes identified in `docs/state-machines.md`. Work only on branch:

`audit/state-machines-retries-concurrency`

Do not merge to `main`, deploy Edge Functions, or apply migrations to a live database without explicit approval.

This is an implementation handoff, not authorization to make broad architectural changes. Preserve existing product behavior unless the change is required to enforce a documented invariant.

## Read first

1. `docs/state-machines.md` — audited state models, invariants, transition tables, evidence, and limitations.
2. GitHub issue [#49 — Prevent duplicate End-of-Day side effects under retries and concurrency](https://github.com/jrod2107/Call-Coach/issues/49).
3. GitHub issue [#50 — Make job visit replacement atomic and safe under overlapping sync runs](https://github.com/jrod2107/Call-Coach/issues/50).
4. GitHub issue [#51 — Make stock receipt and stock creation transitions idempotent and role-safe](https://github.com/jrod2107/Call-Coach/issues/51).

The issues describe confirmed code-path defects and the intended fix outcomes. Re-open the current code before editing; line numbers in the audit are references to the audited baseline and may have changed.

## Required working method

For each issue, follow this sequence:

1. Trace the current caller, database schema, RLS policies, triggers, external side effects, and error handling.
2. Add a regression test that reproduces the existing bug. The test must fail before the fix.
3. Implement the smallest safe correction.
4. Run the targeted tests and relevant existing tests.
5. Test failure, retry, duplicate submission, and concurrency behavior where applicable.
6. Update `docs/state-machines.md` in the same change: states, invariants, transition table, and evidence must describe the corrected implementation.
7. Commit the implementation, tests, and documentation together, or use clearly separated commits that remain on this branch.
8. Report exact commands run, pass/fail results, tests not run, migration requirements, and any remaining uncertainty.

Do not claim a fix is verified if its regression test was not executed. Do not use production data or production side effects for testing.

---

## Work item 1 — End-of-Day send idempotency

**Issue:** [#49](https://github.com/jrod2107/Call-Coach/issues/49)  
**Priority:** P1  
**Primary code:** `supabase/functions/eod-send/index.ts`, related EOD migrations and tests.

### Defect to eliminate

The current flow reads `hcp_note_status`, sends a note to Housecall Pro, and only then persists the status. Concurrent requests can both observe a sendable entry and both perform the external POST. Customer Watch has the same check-then-POST-then-mark pattern. A process crash or network timeout after remote acceptance but before local persistence also makes a retry ambiguous.

### Required behavior

- Concurrent requests must not independently claim the same note delivery or Customer Watch delivery.
- A report's note and Customer Watch work must have independently represented states; do not treat the report's overall `sent` status as proof that every external side effect completed.
- Claims must be atomic in the database, with an owner/token and bounded lease expiry or an equivalently safe recovery mechanism.
- A worker must only finalize a claim it owns.
- A failed request must leave a retryable state when failure is known to have occurred before remote acceptance.
- Ambiguous outcomes (timeout, connection reset, process crash after remote acceptance) must be represented honestly. Do not automatically label them definitely failed if the remote service may have accepted the request.
- Use a stable idempotency key if the receiving API supports one. Verify support from authoritative API behavior/code before relying on it.
- If the receiver does not support idempotency keys, document the achievable delivery semantics and provide a safe reconciliation/manual recovery path. A lease alone does not provide exactly-once external delivery.
- Preserve current authorization, ownership, report-locking, covered-job behavior, and Customer Watch payload semantics.

### Required regression scenarios

1. Two concurrent requests attempt to send the same report; synchronize them at the claim boundary and assert only one worker owns each delivery claim.
2. Two concurrent requests target the same entry; assert no duplicate remote call when the receiver supports idempotency, or assert one active claimant and explicit ambiguous state otherwise.
3. Remote service definitively rejects the request; verify failure is recorded and a later retry can claim it.
4. Remote service accepts the request but the local process fails before status persistence; verify retry/reconciliation follows the documented ambiguity policy and does not silently claim exactly-once behavior.
5. A worker's lease expires; a recovery worker can claim it, and the stale worker cannot finalize the new worker's claim.
6. Covered entries still do not send an HCP note.
7. Already completed note and Customer Watch work are not sent again.
8. One failed note does not incorrectly mark all other entries as delivered.

Use deterministic barriers/fakes; avoid timing-only tests such as arbitrary sleeps.

---

## Work item 2 — Atomic job visit replacement

**Issue:** [#50](https://github.com/jrod2107/Call-Coach/issues/50)  
**Priority:** P1  
**Primary code:** `supabase/functions/jobs-sync/index.ts`, `job_visits` schema, new or existing database RPCs.

### Defect to eliminate

The current sync deletes the existing visit rows and then inserts replacement rows in a separate request. If insertion fails after deletion, the last known good visit set is lost. Overlapping sync runs can interleave replacement operations and allow an older snapshot to overwrite a newer one.

### Required behavior

- Replace a job's visit set atomically: readers must see either the old complete set or the new complete set.
- A failed replacement must leave the previous set intact.
- A valid, complete response containing zero visits may intentionally replace the old set with an empty set.
- A failed, partial, or incomplete fetch must never be interpreted as a valid empty set.
- Older sync generations must not overwrite newer successfully applied generations.
- Preserve visit IDs, job relationships, relevant timestamps, and existing data mapping semantics.
- Keep the sync idempotent when the same complete source snapshot is applied more than once.

Prefer a Postgres RPC that performs generation validation and delete/insert in one transaction. If a staging/versioned design is more appropriate, explain why and ensure promotion is atomic. Do not implement transaction-like behavior using separate REST calls.

### Required regression scenarios

1. Existing visits remain unchanged if replacement validation or insertion fails.
2. A valid empty source response clears the old set atomically.
3. A failed visit fetch preserves the old set.
4. A partial/pagination failure is not treated as an empty set.
5. Start generation N, then N+1; complete N+1 first and N last; assert N cannot overwrite N+1.
6. Apply the same generation twice; assert no duplicates or unintended changes.
7. Two jobs in one batch can succeed/fail independently without corrupting either job's visit set.
8. Verify transaction rollback behavior against a real isolated Postgres/Supabase test database where practical.

---

## Work item 3 — Stock creation and receipt idempotency

**Issue:** [#51](https://github.com/jrod2107/Call-Coach/issues/51)  
**Priority:** P1  
**Primary code:** stock UI and stock migrations, especially `supabase/migrations/20261115000300_stock_v1.sql`.

### Defect to eliminate

The stock INSERT policy permits the `tech` role. The stock guard applies technician field restrictions in the UPDATE branch, but the INSERT branch only stamps creator metadata. Every inserted stock item can decrement a matching `stock_plan.on_order` count. There is no receipt/source idempotency key to distinguish a retry from a second physical unit.

### Required behavior

- Explicitly define which roles may create inventory records and which operation represents receiving ordered stock.
- Enforce the decision in the database (RLS and/or trigger/RPC), not only in the UI.
- If technicians are not intended to create inventory, reject direct authenticated INSERTs for that role.
- Receiving stock and decrementing the corresponding on-order quantity must be one atomic database operation.
- A stable receipt/source identifier must prevent the same receipt line from being applied twice.
- Distinct receipt lines for distinct physical units must still be accepted.
- Keep stock status metadata invariants enforced: held requires a job; used requires a job; non-held rows clear hold metadata; non-used rows clear use metadata.
- Do not silently change current stock statuses, reporting, or historical inventory records.

Before implementing, inspect all callers and determine whether any legitimate workflow currently depends on technicians inserting stock directly. If so, preserve that workflow through an explicitly authorized receipt operation rather than leaving unrestricted INSERT access.

### Required regression scenarios

1. Unauthorized role cannot insert stock through direct PostgREST, even if the UI is bypassed.
2. Authorized stock receipt creates the expected stock row and decrements on-order exactly once.
3. Replay the same receipt key; assert there is no second stock row or second decrement.
4. Two distinct receipt keys for two units both succeed.
5. Concurrent duplicate receipt requests produce one effective receipt.
6. A failed receipt transaction changes neither stock rows nor on-order count.
7. On-order count cannot become negative.
8. Existing technician hold, release, move, and use operations still work within the intended field restrictions.

---

## Cross-cutting quality requirements

- Add tests at the layer where the invariant is enforced. UI tests alone are insufficient for database authorization and concurrency guarantees.
- Prefer deterministic concurrency tests using barriers, controlled promises, and/or database transactions/advisory locks. Avoid flaky sleep-based tests.
- Validate RLS and grants through direct database/API access, not just page visibility.
- Do not weaken constraints or permissions to make tests pass.
- Do not swallow errors. Return useful, non-sensitive diagnostics and preserve retryability.
- Avoid logging customer details, authentication tokens, webhook secrets, or full private payloads.
- Add migration rollback/forward considerations where applicable; follow repository migration conventions.
- Ensure migrations are safe for existing rows and can be applied to a populated database.
- Keep each issue's changes focused. Avoid unrelated refactors.
- Update tests and `docs/state-machines.md` whenever a state, transition, invariant, retry rule, or side effect changes.

## Verification and final report

Before marking an issue complete, report:

| Item | Required evidence |
|---|---|
| Reproduction | Regression test fails against pre-fix behavior |
| Fix | Files and migration/RPC changes made |
| Regression | Exact test names and results |
| Concurrency | Interleaving/retry scenarios executed and results |
| Existing coverage | Relevant existing test commands and results |
| Database | Whether tests used real isolated Postgres/Supabase or mocks |
| Deployment | Whether any migration/function was deployed (default: no) |
| Remaining risk | Any external exactly-once limitation or untested path |
| Documentation | Updated state-machine sections |

A fix is **not complete** merely because the code compiles or the happy-path test passes.

## Suggested execution order

1. **#49 End-of-Day:** highest risk of duplicate customer-facing/external side effects.
2. **#50 Job visits:** protect schedule/dispatch data from destructive partial writes and stale syncs.
3. **#51 Stock:** protect inventory accuracy and database-enforced role boundaries.

If a discovered dependency changes this order, explain the dependency before proceeding.

## Completion definition

All three issues have reproducible regression coverage, corrected database/server behavior, passing relevant tests, and updated state-machine documentation. The changes remain on the audit branch until reviewed and explicitly approved for merge/deployment.
