# Failed-cycle reassessment

The local coordination ledger (`scripts/coord.py`) persists failed implementation cycles separately from blocked external dependencies. The history survives ownership handoffs and task blocking. It requires an explicit reassessment after two failed implementation cycles before the same task can resume; it never releases a live claim silently and never blocks cancellation or honest completion.

## Commands

```powershell
# Record a failed implementation cycle. Claims remain held and state is unchanged.
python scripts/coord.py cycle TASK OWNER failed REVISION "tests failed: missing migration"

# Record a blocked external dependency. This does not count as a failed implementation cycle.
python scripts/coord.py cycle TASK OWNER blocked REVISION "upstream release not yet published"

# After two failed cycles, record the required reassessment before resuming.
python scripts/coord.py reassess TASK OWNER REVISION `
  "Ship the resumable ledger" `
  "Two failed implementation attempts; see cycle notes and failing test output" `
  "Smaller gate in the existing SQLite CLI" `
  "Required: persistent cycles, gate, tests" `
  "Deferred: dashboard UI and external notifications" `
  "Record cycle outcomes explicitly; require reassessment after two failures" `
  "status/show show the gate; resume succeeds after reassessment and cancellation/completion still work"

python scripts/coord.py resume TASK OWNER "scripts/coord.py" REVISION "after reassessment"
```

`reassess` stores seven bounded fields: objective, blocker/evidence, simpler alternative, required work, deferred work, changed approach and user-visible acceptance. Normal commands (`start`, `status`, `show`, `checkpoint`, `handoff`, `resume`, `finding`, `decision`, `usage`) keep their existing behaviour and output keys; new summary fields are additive.

## Behaviour

- `cycle failed` records an implementation failure. `cycle blocked` records an external dependency. Both leave the task state and claims untouched.
- Two `failed` cycles after the latest reassessment set `reassessment_required: true` in `status` and `show`. Another `failed` cycle after a reassessment counts as the first cycle of the next attempt.
- While reassessment is required, `resume` and an `active` checkpoint are rejected. `checkpoint blocked`, `done` and `cancelled`, plus `handoff`, remain available, so claims are released only by the existing explicit blocked/done/cancelled checkpoint rules.
- `handoff` changes the owner but retains cycles and reassessments. The new owner sees the same gate in `status`/`show`.
- `checkpoint done` and `checkpoint cancelled` always succeed even when reassessment is required.
- Reassessment does not reactivate a blocked task or restore claims; a later `resume` reacquires the declared resources normally.

`status` includes `failed_cycles`, `blocked_cycles`, `failed_since_reassessment`, `reassessment_count` and `reassessment_required` per active/blocked task. `show` includes those task fields and recent `cycles` and `reassessments` rows.

## Compatibility and testing

Existing board databases gain the `cycles` and `reassessments` tables automatically on the next CLI call through `CREATE TABLE IF NOT EXISTS`; existing tasks, claims, checkpoints and notes are preserved. No live board or application database is used by the regression suite:

```powershell
python tests/coord_cli.py
```

The isolated test covers the legacy schema, concurrent competing claims, repeated failed cycles, external-only blockers, handoff history, the reassessment gate, claim retention/release, cancellation and honest completion.
