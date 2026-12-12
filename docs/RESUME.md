# Resume

M12–14. Generated Harbor Lights S01E01 with original English and Mexican Spanish SRTs in Processing and two muxed tracks. Jellyfin 12.4 discovered it and the worker notified. 12 unit and 4 live tests passed including three independent inspectors.

Current work and next step — Build diagnostic queries, AI fallback and messaging. Start local servers with scripts/komga.ps1 and scripts/jellyfin.ps1. Status via pnpm mm say status.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 7f5aae1. Run git log -1 --oneline for the newest local checkpoint.
