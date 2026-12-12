# Resume

M08 and M16. 3 live tests passed including concurrent message replay, sampling, confirmation, continuation, next-season limits and actor isolation. The original single-transaction harness masked row locking, so tests now use a fresh schema and independent connections. M05 Toshiba enrollment created new managed folders. Komga loopback listener verified.

Current work and next step — Build validated CBZ publication, scan and delivery. Run scripts/volume.ps1 for identity check.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was e2c802d. Run git log -1 --oneline for the newest local checkpoint.
