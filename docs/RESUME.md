# Resume

M15/M16/M17. 17 unit and 6 live checks passed. Injected replayed Telegram updates into an isolated PostgreSQL schema with fake transport, volume loss, failed notification, retry and missed monitoring. One notice and one request survived duplicate delivery. No external messages sent.

Current work and next step — Exercise dedicated development database restarts, recover a crashed worker, test authorized transfer providers. Then build independent UI prototypes.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 4752934. Run git log -1 --oneline for the newest local checkpoint.
