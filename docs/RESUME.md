# Resume

M33. Verified AniList batch lookup for 154587 and 182255, with 28 and 10 episodes respectively. Five focused tests passed including synthetic refresh, replay, wrong-year and sequel exclusions and TMDB season selection. Live TMDB still needs credentials.

Current work and next step — M34. Verify bounded search diagnostics and redeploy with the serial torrent and series-monitor fixes.

PowerShell from repo root, run . ./scripts/env.ps1 then pnpm test and pnpm lint. For live tests start ./scripts/infra.ps1 then pnpm integration. See TESTING for actual evidence.

Read PROGRESS for earlier work, DECISIONS for safety, MILESTONES and REQUIREMENTS for scope. See BLOCKERS for failures and owner actions. Last verified commit before this checkpoint was 209cb79. Run git log -1 --oneline for the newest local checkpoint.
