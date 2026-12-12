# Resume

M21. 26 unit and 13 live tests passed, lint clean. Verified Komga serves a 1200px generated page and Jellyfin returns HTTP 206 with the requested MKV header. After a failed scan, a second worker verified the published hash without accessing the original. Upgraded sharp to 0.35.5 and reran pnpm audit clean.

Current work and next step — Implement interactive CLI, scoped service startup, transfer controls and final audit. Browser studies remain available on port 4173.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 9f52954. Run git log -1 --oneline for the newest local checkpoint.
