# T3 Code orchestration

T3 Code hosts this project. Codex is the lead provider. OpenCode runs DeepSeek. Use T3 tools for thread, worktree, preference and MCP changes. Prefer shared skills under ~/.agents/skills and repository instructions. Identify provider-specific settings explicitly.

Follow global orchestration rules. The lead uses $agent-orchestrator for planning, decisions, acceptance and review. Delegate substantive authorized execution through T3 to DeepSeek Flash under the spending rules below. Workers execute directly without recursive delegation. Use $local-ai-delegate for suitable bounded text. Keep secrets, private logs, runtime state, media and local-only inputs off hosted models. Respect all project AI restrictions.

## Hybrid workflow

- The lead on `master` owns integration and shared recovery notes. Verify source and focused checks before accepting work.
- Reuse the T3 area chats and worktrees. `mm/store` owns `guide/`, `mm/backend` owns `apps/` and `packages/`, and `mm/qa` owns `tests/` and `browser/`. Other paths are read-only unless explicitly assigned. Wait for a scoped assignment before editing.
- Check the bound worktree, branch, committed base and status before writing. Uncommitted work on master is absent. Block dependent edits until the lead confirms the base. Avoid overlapping writers, shared runtime state and duplicate services.
- Workers report branch, base, changed paths, checks, blockers and recovery notes to the lead. Commit locally only when assigned. Never merge or push from an area chat. The lead reviews and integrates one change at a time.

# Media Manager

Read docs/RESUME.md then docs/MILESTONES.md and relevant sections of docs/REQUIREMENTS.md. Update recovery notes at each verified step and before lengthy operations. Use Conventional Commits locally. Never push. Verify staged paths. Keep credentials, runtime state, media and private logs out of git.

Use strict TypeScript with pnpm and Nest. Keep Controllers/Jobs thin, Actions transactional, Services replaceable and Models explicit. PostgreSQL owns state. Redis/BullMQ handles disposable delivery. Design for redelivery and restart. Scope diagnostics to bounded read-only data. Keep services private.

Protect existing media and Plex. Never format or delete user data. Verify volume identity before media writes. Keep even generated media on verified ExtHDD or in memory. Use authorized fixtures. No implicit AI authorization, destructive conversion or unverified playback claims. Leave final UI and private TikTok work deferred.

## Media Manager spending rules

For Media Manager and its T3 worktrees, these rules override earlier routing, review and Pro defaults. Keep all privacy, approval, recovery and data protections.

- Astra Low leads planning, acceptance and escalation. Prefer one lead and one Flash owner per workstream. Use domain leads only for real coordination. Default maximum three concurrent execution agents project-wide. Workers never delegate. Check active assignments before launching.
- Use T3 OpenCode deepseek/deepseek-flash with explicit variant none for inventory, commands, tests and status, low by default for features, edits, docs and routine reviews, high only for concrete complex debugging. Use deepseek/deepseek-v4-pro only with explicit user approval for that task. Never retry exhausted credits or switch paid providers automatically.
- Filter locally first. Use deterministic scripts for counts and logs, authorized local AI for bounded summaries. Pass minimal relevant evidence. Bundle discovery, fixes and focused checks. Reuse the owner for related fixes. When context goes stale, hand off a short checkpoint with tip, scope, evidence and next step.
- Run focused tests during iteration and the full suite once per integration candidate. Retest affected paths after changes. Reserve independent reviewers for consequential changes such as migrations, cross-component behavior or live rollout. Keep required checks. Routine reports at most 150 words. Update the user on meaningful changes or blockers.
- Soft USD targets per assignment including retries: investigation 0.03, small change 0.08, feature 0.15, complex work 0.30, independent review 0.08. Project target 1.50 per local day. Lead checks local spend at session start and batch boundaries. At target, consolidate and flag before further discretionary paid work. Never claim hard enforcement. See docs/AGENT-SPEND.md on master.
- Media Manager coordination: from any linked checkout use python "$HOME/Documents/ChatGPT/Media Manager/scripts/coord.py" status. Lead reserves an ID, exact files and shared resource keys with start before dispatch. Workers read show ID and checkpoint before handoff. Stop on claim conflicts. See docs/COORDINATION.md on master. No private data in notes.
- Media Manager routing override: use opencode-go/deepseek-v4.1-flash only after T3 exposes it and subscription routing is verified. Keep variant budgets. No automatic direct API fallback, paid overage or model switch. If unavailable report it. Track Go allowance separately from direct costs.
