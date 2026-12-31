# T3 Code orchestration

T3 Code hosts this project. The lead chat handles planning, acceptance and decisions; OpenCode runs DeepSeek. Use T3 tools for threads, worktrees, preferences and MCP changes; prefer shared skills in `~/.agents/skills` and repository instructions and state provider settings explicitly.

The lead reads `~/.agents/skills/agent-orchestrator/SKILL.md` at the start of a chat and after an automatic summary; it holds the shared rules for briefs, small and stalled workers, review, acceptance and worktree cleanup, and this file wins where they differ. Workers do not need it; delegate authorized execution through T3 to DeepSeek under the rules below. Workers execute directly without recursion; use `$local-ai-delegate` for bounded text. Keep secrets, private logs, runtime state, media and local-only inputs off hosted models; respect project AI restrictions and approvals.

## Worktrees and ownership

- `master` is canonical: the lead owns integration and recovery notes and accepts work as the skill describes, reading the full diff for media, security, private data, migrations, deletions and live rollout.
- Reuse T3 area chats/worktrees: `mm/store` owns `guide/`, `mm/backend` owns `apps/` and `packages/`, `mm/qa` owns `tests/` and `browser/`; other paths are read-only unless assigned.
- Before writing, verify worktree, branch, committed base and status. Uncommitted `master` work is absent; block dependent edits until the lead confirms the base. Avoid overlapping writers, shared runtime state, shared builds and duplicate services.
- Workers report branch, base, changed paths, checks, blockers and recovery notes. Commit only when assigned, stage only assigned paths, preserve unrelated edits; never merge from an area chat. Push each assigned commit to `origin` on the same branch right after it passes checks so the remote is backed up; never force-push or push unrelated branches. The lead integrates one change at a time and pushes `master` to `origin` after every accepted integration.

# Media Manager

Read `docs/RESUME.md`, `docs/MILESTONES.md` and relevant `docs/REQUIREMENTS.md` sections; update recovery notes at verified steps and before lengthy operations. Use Conventional Commits, verify staged paths, and push every verified commit promptly to `origin` (never force-push) so the remote stays up to date and backed up. The GitHub repository is public: keep credentials, runtime state, media and private logs out of git. Commits and pull requests carry no AI co-author or attribution lines.

Use strict TypeScript with pnpm and Nest: thin Controllers/Jobs, transactional Actions, replaceable Services, explicit Models. PostgreSQL owns state; Redis/BullMQ handles disposable delivery; design for redelivery and restart. Keep diagnostics bounded read-only and services private.

Protect existing media and Plex; never format or delete user data. Verify volume identity before media writes and keep even generated media on verified ExtHDD or in memory. Use authorized fixtures. No implicit AI authorization, destructive conversion or unverified playback claims; leave final UI and private TikTok work deferred.

## Routing, spend and workflow

These override earlier routing, review and Pro defaults while keeping privacy, approval, recovery and data protections.

- Prefer one lead and one Flash owner per workstream; domain leads only for real coordination. No fixed limit on concurrent execution agents; avoid overlapping writers and shared resource conflicts. Workers never delegate. Check active assignments first.
- Use T3 provider `opencode-go` with model `routerplus/deepseek-v4.1-flash-1214` (RouterPlus pass) and `low` variant by default; use `high` for independent reviewers and concrete complex debugging. Do not request the `none` variant (unavailable). No direct `deepseek/*` billing, paid overage or `deepseek/deepseek-v4-pro` without explicit user permission for that task; never auto-fallback, switch paid providers or retry exhausted credits. If unavailable or subscription routing is unverified, report the blocker.
- Search first, read targeted ranges and filter locally. Prefer a local code index before broad search once available. Use deterministic scripts for counts/logs and authorized local AI for bounded summaries; pass minimal evidence. Bundle discovery, fixes and focused checks; reuse the owner. On stale context, hand off a short checkpoint with tip, scope, evidence and next step.
- For hard research with scattered or conflicting answers that official docs do not settle, the lead uses `$deep-swarm`. Skip it for code, single facts and anything one search answers. Public questions only: no private logs, credentials, media details or home paths in briefs or searches.
- Run focused tests during iteration and the full suite once per integration candidate. Update the user on meaningful changes and blockers.
- Use one independent Flash reviewer for features, complex fixes, migrations, cross-component behavior or live rollout; skip small edits, docs and investigation. The skill says how.
- After two failed implementation cycles, stop and reassess before more edits: objective, evidence, blocker, simpler approach, optional scope, changed strategy, user-visible check.
- Soft USD targets per assignment (investigation 0.03, small 0.08, feature 0.15, complex 0.30, review 0.08; project $1.50/local day) are advisory; the lead checks spend at session start and batch boundaries and flags the target. See `docs/AGENT-SPEND.md`; track Go allowance separately from direct API costs.
- Coordinate with master `scripts/coord.py` (`status`, `start`, `show`, `checkpoint`): the lead reserves task ID, exact files and shared keys; workers stop on conflicts and record checkpoints; no private data in notes. See `docs/COORDINATION.md`.

## Worker rules

Workers load this file themselves, so briefs repeat only two rules: do not delegate, and no private data. Push assigned verified commits to `origin` (same branch) promptly; never force-push.

- Work directly. Give every command a timeout; start services detached without piping output; never end the turn with a command still running.
- Before reporting, try to break your own work with tests, starting from the brief's list of what could go wrong. Fix what you find inside the assignment. Report side issues, do not fix them.
- After the last edit on code changes, run `pnpm check` and focused tests, and quote each command, exit status and test totals. Reports are 150 words or less, excluding that evidence.
- Commit after each finished requirement once build and focused tests pass, and mark unfinished work WIP within 30 minutes. No AI attribution in commits.
- Stop after 10 minutes or two failed attempts on one problem: commit, and report what was tried and ruled out.
- Do not change behaviour, approvals or test expectations beyond the requirements, and justify any changed expectation.
