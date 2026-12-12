# Resume

M05/M10/M11/M17. Verified the live first slice. Signal Harbor 1–3 confirmed, queued, generated, validated, checksummed and published on ExtHDD. Komga returned three READY books. One availability notice followed. 7 unit and 3 live checks passed.

Current work and next step — Exercise failure recovery, then implement generated bilingual video and Jellyfin. See scripts/komga.ps1 and scripts/setup-komga.ps1. Komga http://127.0.0.1:25601 uses manager@localhost.invalid and KOMGA_PASSWORD in ignored .env.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 8e1529f. Run git log -1 --oneline for the newest local checkpoint.
