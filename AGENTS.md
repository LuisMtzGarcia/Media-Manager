# T3 Code orchestration

T3 Code hosts this project. Codex leads planning, acceptance, decisions and review; OpenCode runs DeepSeek. Use T3 tools for threads, worktrees, preferences and MCP changes; prefer shared skills in `~/.agents/skills` and repository instructions and state provider settings explicitly.

The lead uses `$agent-orchestrator`; delegate authorized execution through T3 to DeepSeek under the rules below. Workers execute directly without recursion; use `$local-ai-delegate` for bounded text. Keep secrets, private logs, runtime state, media and local-only inputs off hosted models; respect project AI restrictions and approvals.

## Worktrees and ownership

- `master` is canonical: the lead owns integration and recovery notes and verifies source plus focused checks before acceptance.
- Reuse T3 area chats/worktrees: `mm/store` owns `guide/`, `mm/backend` owns `apps/` and `packages/`, `mm/qa` owns `tests/` and `browser/`; other paths are read-only unless assigned.
- Before writing, verify worktree, branch, committed base and status. Uncommitted `master` work is absent; block dependent edits until the lead confirms the base. Avoid overlapping writers, shared runtime state, shared builds and duplicate services.
- Workers report branch, base, changed paths, checks, blockers and recovery notes. Commit locally only when assigned, stage only assigned paths, preserve unrelated edits; never merge or push from an area chat. The lead integrates one change at a time.

# Media Manager

Read `docs/RESUME.md`, `docs/MILESTONES.md` and relevant `docs/REQUIREMENTS.md` sections; update recovery notes at verified steps and before lengthy operations. Use Conventional Commits locally, never push, verify staged paths, and keep credentials, runtime state, media and private logs out of git.

Use strict TypeScript with pnpm and Nest: thin Controllers/Jobs, transactional Actions, replaceable Services, explicit Models. PostgreSQL owns state; Redis/BullMQ handles disposable delivery; design for redelivery and restart. Keep diagnostics bounded read-only and services private.

Protect existing media and Plex; never format or delete user data. Verify volume identity before media writes and keep even generated media on verified ExtHDD or in memory. Use authorized fixtures. No implicit AI authorization, destructive conversion or unverified playback claims; leave final UI and private TikTok work deferred.

## Routing, spend and workflow

These override earlier routing, review and Pro defaults while keeping privacy, approval, recovery and data protections.

- Astra Low leads planning, acceptance and escalation. Prefer one lead and one Flash owner per workstream; domain leads only for real coordination. No fixed limit on concurrent execution agents; avoid overlapping writers and shared resource conflicts. Workers never delegate. Check active assignments first.
- Use T3 provider `opencode-go` with model `routerplus/deepseek-v4.1-flash-1214` (RouterPlus pass) and `low` variant by default; use `high` for independent reviewers and concrete complex debugging. Do not request the `none` variant (unavailable). No direct `deepseek/*` billing, paid overage or `deepseek/deepseek-v4-pro` without explicit user permission for that task; never auto-fallback, switch paid providers or retry exhausted credits. If unavailable or subscription routing is unverified, report the blocker.
- Search first, read targeted ranges and filter locally. Prefer a local code index before broad search once available. Use deterministic scripts for counts/logs and authorized local AI for bounded summaries; pass minimal evidence. Bundle discovery, fixes and focused checks; reuse the owner. On stale context, hand off a short checkpoint with tip, scope, evidence and next step.
- For hard research with scattered or conflicting answers that official docs do not settle, the lead uses `$deep-swarm`. Skip it for code, single facts and anything one search answers. Public questions only: no private logs, credentials, media details or home paths in briefs or searches.
- Run focused tests during iteration and the full suite once per integration candidate; retest affected paths. Before reporting done on code changes, run `pnpm check` and focused tests after the last edit and quote each command, exit status and test totals. Routine reports <=150 words, excluding that evidence; update the user on meaningful changes/blockers.
- Use one independent Flash reviewer for features, complex fixes, migrations, cross-component behavior or live rollout; skip small edits, docs and investigation. Follow "Verify nontrivial changes" in `$agent-orchestrator`: one review, one repair round, then the lead decides. Trial this on the first 8 qualifying tasks, recording review cost, confirmed findings, false alarms and rework in the `docs/AGENT-SPEND.md` scorecard notes; then keep, narrow or drop it.
- After two failed implementation cycles, stop and reassess before more edits: objective, evidence, blocker, simpler approach, optional scope, changed strategy, user-visible check.
- Soft USD targets per assignment (investigation 0.03, small 0.08, feature 0.15, complex 0.30, review 0.08; project $1.50/local day) are advisory; the lead checks spend at session start and batch boundaries and flags the target. See `docs/AGENT-SPEND.md`; track Go allowance separately from direct API costs.
- Coordinate with master `scripts/coord.py` (`status`, `start`, `show`, `checkpoint`): the lead reserves task ID, exact files and shared keys; workers stop on conflicts and record checkpoints; no private data in notes. See `docs/COORDINATION.md`.
- Keep workers small and unstuck; see "Keep workers small and unstuck" in `$agent-orchestrator` for the full rules. One assignment covers one area, at most five related requirements, sized for about 45 minutes; split larger work and repair rounds over five findings. Never add requirements to a running worker; steer only for safety or course correction.
- On each wake-up (completion or user message), check each running worker once: 10 minutes with no activity and no command running means stalled; 45 minutes with no commit means look at it. Do not poll.
- For a stalled worker, read its last steps and uncommitted changes, restart once with a shorter brief that says commit first; if it stalls again, cancel it and give a fresh worker a short checkpoint and smaller scope. Never discard changes unread.
- Every brief tells workers to commit after each finished requirement once build and focused tests pass, mark unfinished work WIP within 30 minutes, give every command a timeout, start services detached without piping output, and never end the turn with a command still running.
- Workers stop after 10 minutes or two failed attempts on one problem, commit and report what was tried and ruled out. Side issues are reported, not fixed; do not change behaviour, approvals or test expectations beyond the requirements, and justify any changed expectation.
