# Resume

M13/M17/M21. Hardened scan and notification recovery. Missing authorization blocks a non-generated job. The worker now rechecks published subtitle hashes before and after scanning and before a delayed notification. Reloaded the idle project worker, seven private ports verified and launcher smoke test passed.

Current work and next step — Finish the owner report, reproducible test summary and local commits. Then verify authorized live accounts or device tests when available.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was f09b2b4. Run git log -1 --oneline for the newest local checkpoint.
