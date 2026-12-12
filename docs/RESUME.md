# Resume

M21 review. Fixed stale season carryover on cross-title requests, wrong item kinds, seeded metadata overwrite and cross-actor duplicate detection. Corrected 1986 Transformers provider ID and 2018 Superior run. Migration 002 applied twice. 22 unit and 8 integration tests passed.

Current work and next step — Use the new source and progress tables for owner-approved intake and resumable publication. Verify rotation, notifications and guardrails.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 4210b62. Run git log -1 --oneline for the newest local checkpoint.
