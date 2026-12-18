# T3 Code orchestration

T3 Code hosts this project. Codex is the lead provider. OpenCode runs DeepSeek. Use T3 tools for thread, worktree, preference and MCP changes. Prefer shared skills under ~/.agents/skills and repository instructions. Identify provider-specific settings explicitly.

Follow global orchestration rules. The lead uses $agent-orchestrator for planning, decisions, acceptance and review. Delegate substantive authorized execution through T3 to DeepSeek Flash, escalating difficult work to V4 Pro. Workers execute directly without recursive delegation. Use $local-ai-delegate for suitable bounded text. Keep secrets, private logs, runtime state, media and local-only inputs off hosted models. Respect all project AI restrictions.

## Hybrid workflow

- The lead on `master` owns integration and shared recovery notes. Verify source and focused checks before accepting work.
- Reuse the T3 area chats and worktrees. `mm/store` owns `guide/`, `mm/backend` owns `apps/` and `packages/`, and `mm/qa` owns `tests/` and `browser/`. Other paths are read-only unless explicitly assigned. Wait for a scoped assignment before editing.
- Check the bound worktree, branch, committed base and status before writing. Uncommitted work on master is absent. Block dependent edits until the lead confirms the base. Avoid overlapping writers, shared runtime state and duplicate services.
- Workers report branch, base, changed paths, checks, blockers and recovery notes to the lead. Commit locally only when assigned. Never merge or push from an area chat. The lead reviews and integrates one change at a time.

# Media Manager

Read docs/RESUME.md then docs/MILESTONES.md and relevant sections of docs/REQUIREMENTS.md. Update recovery notes at each verified step and before lengthy operations. Use Conventional Commits locally. Never push. Verify staged paths. Keep credentials, runtime state, media and private logs out of git.

Use strict TypeScript with pnpm and Nest. Keep Controllers/Jobs thin, Actions transactional, Services replaceable and Models explicit. PostgreSQL owns state. Redis/BullMQ handles disposable delivery. Design for redelivery and restart. Scope diagnostics to bounded read-only data. Keep services private.

Protect existing media and Plex. Never format or delete user data. Verify volume identity before media writes. Keep even generated media on verified ExtHDD or in memory. Use authorized fixtures. No implicit AI authorization, destructive conversion or unverified playback claims. Leave final UI and private TikTok work deferred.
