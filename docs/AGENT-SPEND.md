# Media Manager agent spend experiment

**Owner** Project lead. **Start** December 22, 2026, Mexico City time.

## Baseline saved before rollout

OpenCode recorded $16.4716 for 137 DeepSeek sessions at 03:45:36 local on December 22. This includes $6.2235 for Pro and $10.2481 for Flash. Input 17,481,208, cache reads 1,072,103,296, output 3,276,564, reasoning 5,687,015. Keep counters separate. Cached reads have different prices. These are estimates from local session accounting, excluding Codex and other providers. Check provider billing separately if available.

| Session start day | Sessions | DeepSeek USD | Flash only USD |
|---|---:|---:|---:|
| Dec 18 | 36 | 6.8649 | 0.6414 |
| Dec 19 | 30 | 2.0001 | 2.0001 |
| Dec 21 | 44 | 4.0820 | 4.0820 |
| Dec 22 partial | 27 | 3.5247 | 3.5247 |

Historical daily figures assign the entire session to its start day. Three prior active dates excluding the partial day averaged **$4.3157/day**, or **$2.2412/day Flash only**. These are rough reference points. One expensive Pro session skews the overall average. Runtime, workload and historical costs per accepted task were not recorded consistently.

## Collect without calling a model

Run in PowerShell in the main checkout. The lead should reuse a daily opening snapshot across all agents. Before resuming paid work after the outage save an opening reading. Use unique labels, for example day2-open and day2-close on the next active day.

```powershell
Set-Location "$HOME/Documents/ChatGPT/Media Manager"
python scripts/agent-spend.py --save day1-open
# At batch boundaries
python scripts/agent-spend.py --since day1-open
# After the final batch
python scripts/agent-spend.py --since day1-open --save day1-close
# Cumulative change since the original checkpoint
python scripts/agent-spend.py
```

The script reads only aggregate OpenCode session metadata for the main checkout and T3 worktrees. Snapshots stay under ignored .runtime/agent-spend on this machine. It refuses duplicate labels. Deltas include resumed sessions. Session count is net new sessions, not tasks. Check for spend between close and next opening, include it once in the period total. Investigate deleted sessions, model changes, pricing changes or counter resets before drawing conclusions. If a baseline file is lost, use a new opening snapshot and keep periods separate.

## Recovery checkpoint

The spending policy applies to Media Manager through repository and local Codex/OpenCode instructions. Budgets are advisory. No automatic billing block or scheduled job is installed. The original aggregate snapshot is named baseline. Do not commit local snapshots or provider data.
