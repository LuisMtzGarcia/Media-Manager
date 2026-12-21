# Dolby Vision conversion CLI

Manual, owner-driven conversion lifecycle for Profile 7 MEL/FEL review. This is
private staging work only: it never publishes to Jellyfin or Plex, never replaces
or removes a source, and never deletes a candidate or partial output.

The CLI requires the parallel typed adapters `packages/core/dv-engine.ts` and
`packages/core/dv-verify.ts`. They are loaded dynamically at execution time, so
type-checking and offline tests do not need those files present.

## Adapter contracts

`./dv-engine` exports:

- `inspectDv(source: string, workDir: string): Promise<DvInspection>` where
  `DvInspection` is `{ profile, layer, sourceHash, eligible, losses, tools }`.
- `convertDv(source: string, workDir: string, expectedHash: string): Promise<{ output, outputHash, inspection }>`.

`./dv-verify` exports:

- `verifyDv(source: string, candidate: string, workDir: string): Promise<{ verified, issues, sourceHash, outputHash }>`.

Every invocation receives a new, unique, empty work directory on the verified
managed ExtHDD under `D:\MediaManager\Processing\DV\<scope>\<uuid>`. Nothing is
resumed or overwritten in an earlier directory.

## Commands

Run through the manager entry point, for example `node dist/apps/manager/main.js dv ...`.
Output is JSON.

```
mm dv inspect <source>
mm dv propose <source>
mm dv approve <job-id> <exact-recipe-hash>
mm dv run <job-id>
mm dv status <job-id>
mm dv verify <job-id>
mm dv restart <job-id>
```

### `dv inspect <source>`

Read-only classification using a new work directory. Returns the normalized
inspection plus `action` (`preserve`, `hold` or `propose-conversion`). Ineligible
profiles are reported without a conversion recipe and never converted. Profile 5
and 8.1 report `preserve`; Profile 7 without a convertible MEL/FEL classification
and disclosed losses reports `hold`.

### `dv propose <source>`

Repeats the inspection and requires a convertible Profile 7 MEL/FEL inspection
with at least one disclosed loss and versioned tools. Creates or returns the
durable `proposed` job keyed by source SHA-256, recipe (operation, profile, layer,
losses, tool versions, destination) and recipe hash. Duplicate proposals return
the existing job with `deduplicated: true`; `approve` is still required.

### `dv approve <job-id> <exact-recipe-hash>`

Approves the exact stored recipe hash only. The approval record binds the recipe
hash, source hash, disclosed losses, tool versions, destination, UTC approval
time and expiry (24 hours by default). A wrong or stale recipe hash is refused.
Approval can be refreshed for the same unchanged recipe after expiry or after a
failed/quarantined attempt. A changed source, tool version or loss disclosure
requires a fresh proposal and a fresh exact approval.

### `dv run <job-id>`

Requires state `approved` with a current approval. Runs only by explicit job ID:

1. Claims the job atomically in PostgreSQL with a lease token and attempt count.
2. Re-verifies the managed ExtHDD source, containment and source SHA-256.
3. Re-inspects in a new empty work directory. Any tool-version, loss, source,
   destination or recipe mismatch refuses conversion and clears the approval.
4. Converts in another new empty work directory with the approved expected hash.
5. Requires the candidate to be a new regular single-link file contained in that
   work directory, hashes it, checks the returned output hash, and rechecks that
   the source hash is unchanged.
6. Records state `converted` with candidate path and output hash.

A duplicate `run` on an already `verified` job checks the existing candidate
hashes and returns that verified result without converting again. Concurrent
runs are refused. A failed conversion records `failed` with a bounded error code;
partial output stays in its staging directory.

While `running`, the lease is renewed periodically for the whole operation (see
[Lease renewal and approval expiry](#lease-renewal-and-approval-expiry)). A
successful conversion commits only while the same state, lease token, unexpired
lease and approval are still valid; a superseded or expired lease fails with
`DV_LEASE_LOST` and cannot overwrite newer work.

### `dv status <job-id>`

Returns the durable job record, approval validity, verification evidence and up
to 100 audit events in order.

### `dv verify <job-id>`

Requires state `converted` or `verified` and a current approval. Claims the job
with a lease, rechecks the source hash, approval binding, recipe/tool/loss state,
candidate containment, candidate hash and then calls `verifyDv` in a new empty
work directory. Requires `verified: true`, no issues, and matching source and
output hashes, then records state `verified`. Any refusal, hash mismatch, tool
change or expired approval records `quarantined` and fails closed. Candidate and
source files are never moved or deleted. Verification holds its own renewed
lease for the entire operation; success requires that lease to remain unexpired
and approval-valid at commit, and late results from a stale lease fail with
`DV_LEASE_LOST` without changing the current row.

### `dv restart <job-id>`

Manual recovery after review:

- Active `running` or `verifying` leases are refused (`DV_ACTIVE`); expired
  leases return to `approved` with an `interrupted` audit event. If the approval
  is no longer valid, the stale job becomes `failed` with the approval cleared.
- `failed`, `interrupted` or `quarantined` jobs with a current approval return to
  `approved` and clear current candidate references; old files stay on disk.
  Without a current approval, re-approve the exact recipe or propose a fresh job.
- `verified`, `converted`, `proposed` and `approved` jobs are refused with
  `DV_STATE`.

A retry always converts from the untouched source in a new unique empty work
directory. A late result from a superseded lease fails with `DV_LEASE_LOST` and
cannot overwrite the current row or candidate.

## Lease renewal and approval expiry

`run` and `verify` claim the job with a lease token and a 10-minute
`DV_LEASE_TTL_MS` lease. While the operation is `running` or `verifying`, a
periodic fenced heartbeat renews the lease every third of the TTL (200 seconds
with the default) until the operation finishes or fails:

- Each renewal runs transactionally: it locks the job, requires the same job ID,
  `running`/`verifying` state, lease token, an unexpired current lease and a
  still-valid approval binding/expiry, then updates `lease_expires` with a
  conditional `UPDATE` fenced by `id`, `state`, `lease_token` and
  `lease_expires > now`. An expired, superseded or mismatched lease is never
  extended and cannot be resurrected by a late renewal.
- Renewals never overlap: the next timer is scheduled only after the previous
  renewal settles. A transient renewal error is retried at the next interval
  while the last confirmed lease is still unexpired; once it reaches confirmed
  expiry the lease is treated as lost and renewal stops immediately.
- Every awaited operation step checks for lease loss. Completion and failure
  always stop the heartbeat, wait for an in-flight renewal to settle and clear
  its timer. Success commits require an unexpired, matching lease and current
  approval in the final transaction; failure/quarantine settles the row and
  clears the lease with the same token fence. A stale owner can only settle its
  own still-matching row, never a newer owner's state or candidate.
- While the heartbeat is active, `restart` refuses the lease as `DV_ACTIVE` and
  concurrent `run`/`verify` refuse it as `DV_BUSY`; an expired lease only
  becomes recoverable after renewals stop, the lease expires or the process
  dies.

Approval expiry and binding are checked at claim time, on every renewal and
again inside the final commit transaction. If the approval expires or otherwise
becomes invalid mid-operation, the operation fails closed: `run` records
`failed` with `DV_APPROVAL_EXPIRED` (or the other approval problem), clears the
approval and never records `converted`; `verify` records `quarantined` with the
approval problem, clears the approval, keeps the candidate on disk and never
records `verified`. A failure observed after approval expiry also clears the
expired approval record. Exact re-approval of the unchanged recipe is required
before a retry; an expired approval can never authorize conversion or
verification, including for long-running operations that started while it was
still valid.

## Safety boundaries

- Source must be a regular, non-symlink, single-link file contained in the
  verified managed ExtHDD root and outside `Processing\DV`. System temporary
  storage and network/unmanaged paths are refused.
- Free space is checked with the existing capacity margin before work.
- Job creation, approvals, leases, evidence and events live in PostgreSQL
  migration `0102_dv_jobs.sql`; `dedup_key` is unique.
- Source hashes are recomputed before and after inspection/conversion/verification.
  Approval expiry or revocation, changed losses, tools, source hash or output
  hash invalidates the decision.
- Original sources and existing candidates are preserved. There is no
  publication, library replacement, removal approval or deletion command.

## Error codes

Failures use uppercase error codes so `main.ts` reports them directly, including
`DV_NOT_ELIGIBLE`, `DV_SOURCE_UNSAFE`, `DV_SOURCE_CHANGED`, `DV_SOURCE_HASH`,
`DV_TOOL_CHANGED`, `DV_LOSS_CHANGED`, `DV_APPROVAL_REQUIRED`,
`DV_APPROVAL_EXPIRED`, `DV_RECIPE_MISMATCH`, `DV_BUSY`, `DV_STALE_RUN`,
`DV_ACTIVE`, `DV_LEASE_LOST`, `DV_OUTPUT_UNSAFE`, `DV_OUTPUT_HASH`,
`DV_CONVERT_FAILED`, `DV_VERIFY_FAILED`, `DV_VERIFY_ERROR`, `DV_STATE`,
`DV_NOT_FOUND` and `DV_USAGE`.
