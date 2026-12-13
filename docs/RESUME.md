# Resume

M29/M30 in progress. Verified owner-scoped reviews, source revocation, explicit extras, disabled-by-default acquisition, concurrent idempotency, alert delivery, daily expiry, retry and provider cooldown. Five integration checks passed. Added operator API with a distinct token.

Current work and next step — Implement transport, archive tests and worker wiring, then exercise all categories. Existing worker still serves previous build. After Hours PID 25092.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 5905936. Run git log -1 --oneline for the newest local checkpoint.
