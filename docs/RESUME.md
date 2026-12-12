# Resume

M10/M16. Added release and progress tables, local edition feed, TMDB season refresh and scheduled reconciliation. Real Komga volume test represented four chapters with one file, retained page position through an upgrade in the preferred edition and requested remaining units exactly once. Three focused checks passed.

Current work and next step — Audit worker after interruption, verify real server reading and playback endpoints, improve provider operations and startup. See releases.ts and 003.sql.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 30f938b. Run git log -1 --oneline for the newest local checkpoint.
