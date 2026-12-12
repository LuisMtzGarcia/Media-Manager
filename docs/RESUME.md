# Resume

M09/M13/M17. Connected owner-approved files to pending requests. Tested missing or stale identity, rehash before processing, partial MKV copy resume and real Komga notice. 10 live tests passed, strict build and lint clean. Existing sources remain untouched.

Current work and next step — Finish sanitized logging rotation, subtitle acquisition/sync, progress, startup and handoff. Intake commands in apps/manager/main.ts and packages/core/intake.ts.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 6dfd5dd. Run git log -1 --oneline for the newest local checkpoint.
