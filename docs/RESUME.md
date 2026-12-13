# Resume

M32. Fixed paused-complete qBittorrent packs and added an authorization recheck immediately before start. Both loopback tests passed. All 33 requested pieces matched, zero pieces of the third issue were requested, both SHA-256 hashes matched after real Komga publication of Tidal Charts, and exactly one notice was recorded. Test peers initiated connections to the isolated profile for the pack after outbound reconnects stalled. Nine focused checks and lint passed.

Current work and next step — M33. Verify exact-ID monitoring of ongoing anime and reload the idle worker with both changes. Keep After Hours running.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 1f27eb7. Run git log -1 --oneline for the newest local checkpoint.
