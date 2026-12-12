# Requirements trace and acceptance

[ ] Pending, [~] in progress, [x] implemented and verified, [!] blocked, [-] intentionally deferred. Numbers in parentheses reference REQUIREMENTS.md. Follow numeric order unless prerequisites allow an earlier slice. Each row has two independently checkable outcomes.

## M00 Memory and Git (1–4)
- [x] Verify identity and ignores
- [x] Recover from clean checkout and notes

## M01 Host (3,6)
- [x] Audit tools and hardware
- [x] Verify standalone Node and pnpm

## M02 Workspace (5,20)
- [x] Boot strict Nest CLI
- [x] Run lint, build and tests

## M03 State (5,9)
- [x] Apply PostgreSQL migrations twice
- [ ] Restart Redis and replay queued work

## M04 Diagnostics (15)
- [x] Redact and rotate structured logs
- [x] Query filtered bounded read-only traces and health

## M05 Storage (7)
- [x] Verify volume and reject insufficient space
- [x] Resume and publish without overwrite

## M06 Catalog (8,11,14)
- [x] Match by alias, run, year and provider ID
- [x] Fetch licensed metadata and art

## M07 AI (3,8)
- [x] Verify inference and fallback
- [x] Reject ambiguous near matches

## M08 Requests (8)
- [x] Persist confirmation and context
- [x] Replay without duplicate effects

## M09 Transfers (10)
- [x] Rank and inspect authorized sources
- [x] Test resume, cancellation, integrity and quarantine

## M10 Books (9,11)
- [x] Validate CBZ and ComicInfo
- [x] Verify order, artwork and upgrade coverage

## M11 Komga (11)
- [x] Run isolated server and scan
- [ ] Confirm books through API and reader

## M12 Video (12)
- [x] Inspect generated video
- [x] Check DV and audio reports and hash approvals

## M13 Subtitles (13)
- [x] Match and preserve full tracks
- [x] Hold missing or drifting subtitles

## M14 Jellyfin (12)
- [x] Run isolated server and verify scan
- [ ] Verify Infuse on target devices

## M15 Messaging (8)
- [x] Test authorized Telegram polling and replay
- [ ] Verify live delivery

## M16 Monitoring (9)
- [x] Verify samples, explicit requests and continuation
- [x] Reconcile missed scheduler checks

## M17 Orchestration (5,19,20)
- [x] Demonstrate first vertical slice
- [x] Inject worker and notification failures

## M18 Network (18)
- [x] Document throughput and private access
- [ ] Measure actual LAN path

## M19 Dashboard (15,16)
- [x] Query storage, health, jobs and errors
- [x] Check private access and performance

## M20 Experiments (16)
- [x] Exercise three 3D and four 2D studies
- [x] Check tablet layouts and retail guide

## M21 Review (20–22)
- [ ] Verify fault matrix and remediate
- [ ] Reconcile history, evidence and handoff

- [-] Final UI selection (§16) awaits owner review.
- [-] Separate future library (§17) documented in PLAN only.
