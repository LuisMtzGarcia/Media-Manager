# Resume

M03. PostgreSQL migration applied twice with matching hashes. 2 live tests passed for title matching and BullMQ deduplication and scheduler on Memurai. Portable JRE 21 and Komga jar verified by SHA256.

Current work and next step — Implement request transactions, storage enrollment and first scan.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 6412879. Run git log -1 --oneline for the newest local checkpoint.
