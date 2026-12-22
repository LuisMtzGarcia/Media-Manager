# Media Manager coordination in T3 Code

T3 owns agents and worktrees. The lead registers a task before dispatch and passes its ID to the owner. SQLite stores short shared handoffs, not message history. Run from any linked worktree using the main checkout's script. The database lives in the Git common directory under local-coordination/board.sqlite3. Other clones and machines have separate boards. No application DB, network service or daemon is involved.

## Example lifecycle in PowerShell

```powershell
$board = "$HOME/Documents/ChatGPT/Media Manager/scripts/coord.py"
python $board init
python $board status
python $board start example worker-a (git rev-parse --short HEAD) "Check migration" migration:0110 packages/core/example.ts
python $board show example
python $board decision example worker-a "Keep legacy rows compatible"
python $board finding example worker-a "Existing schema confirmed"
python $board checkpoint example worker-a blocked abc1234 "Waiting for schema owner"
python $board resume example worker-a migration:0110 packages/core/example.ts abc1234 "Dependency ready"
python $board handoff example worker-a worker-b abc1234 "Verify acceptance"
python $board checkpoint example worker-b done def5678 "Isolated database check passed"
```

- Claim exact repo-relative files and shared keys such as migration:0110, runtime:api-worker, build:shared-dist or git:master-index. Case and slashes normalize. No directory wildcards. Add all resources up front. To change scope, stop writing, checkpoint blocked, then resume with the full new list.
- Each reservation is one transaction. A conflict or fourth active task fails without leaving partial claims. Active checkpoints and handoffs retain claims. Blocked, done and cancelled release them. A crash leaves ownership intact. Confirm the old owner stopped in T3 before handing off or cancelling. Owner labels coordinate trusted agents and are not authentication. Git and T3 do not automatically enforce this protocol.
- Use unique task IDs. Record the actual commit or base revision, checks and next step. Show returns the ten most recent rows per category. Keep goals and notes under 500 characters. Never put secrets, raw logs, user messages, media or private paths in the board.
- Optional usage event syntax is `usage TASK OWNER UNIQUE_EVENT PROVIDER TOKENS USD_MICROS`. Use only known amounts. Duplicate event IDs fail. Do not treat subscription usage as marginal cash charges. This manual ledger does not replace [the spend tracker](AGENT-SPEND.md), which currently filters direct DeepSeek sessions only.
- Regression check: `python tests/coord_cli.py` uses a disposable repo and no paid calls.

## OpenCode Go routing

Use [OpenCode Go](https://opencode.ai/docs/console/go/) through the OpenCode backend in T3. The model identifier is `opencode-go/deepseek-v4.1-flash`. Direct `deepseek/deepseek-flash` is separately billed.

1. Activate the Go plan in Console and use OpenCode's /connect command to sign in to OpenCode. DeepSeek requires the Global region. Review privacy settings before enabling it. Leave Use balance off for subscription-only testing.
2. Confirm /models lists the exact Go model, then verify T3 orchestrator capabilities expose the same ID and supported variant. If necessary refresh provider discovery after sign-in.
3. With the subscription active and overages off, test one minimal non-private instruction through T3. Confirm the executed model and the Console Go allowance change before resuming normal delegations. If absent or unverified, report the blocker. Never fall back to direct billing automatically.
4. Track subscription fees, allowance used and overages separately during the spending experiment. A zero direct-API delta alone does not establish savings.
