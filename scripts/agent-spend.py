"""Local OpenCode counter snapshots. No prompt, message or credential access."""
import argparse
import datetime as dt
import json
from pathlib import Path
import sqlite3

args = argparse.ArgumentParser(description=__doc__)
args.add_argument('--save', metavar='LABEL', help='Create a new snapshot without overwriting')
args.add_argument('--since', default='baseline', help='Compare against a saved label')
opt = args.parse_args()
home = Path.home()
folder = Path(__file__).resolve().parents[1] / '.runtime' / 'agent-spend'
roots = [home / 'Documents/ChatGPT/Media Manager', home / '.t3/worktrees/Media Manager']
def snapshot(label):
    if not label or not all(c.isalnum() or c in '-_' for c in label):
        raise SystemExit('Use a simple label such as day1.')
    return folder / (label + '.json')

db = home / '.local/share/opencode/opencode.db'
filters = []
params = []
for root in roots:
    name = root.as_posix().lower()
    filters.append("(dir = ? OR instr(dir, ?) = 1)")
    params.extend([name, name + '/'])
sql = """
WITH usage AS (
 SELECT lower(replace(directory, char(92), '/')) dir,
 json_extract(model,'$.id') model_id, cost, tokens_input, tokens_cache_read,
 tokens_cache_write, tokens_output, tokens_reasoning
 FROM session_v2 WHERE json_extract(model,'$.providerID')='deepseek'
)
SELECT count(*),sum(cost),sum(tokens_input),sum(tokens_cache_read),
 sum(tokens_cache_write),sum(tokens_output),sum(tokens_reasoning),
 sum(CASE WHEN model_id='deepseek-v4-pro' THEN cost ELSE 0 END)
FROM usage WHERE """ + ' OR '.join(filters)
with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True) as conn:
    values = conn.execute(sql, params).fetchone()
if not values[0]:
    raise SystemExit('No matching project sessions. Check paths and OpenCode schema.')
keys = ['sessions','cost_usd','input','cache_read','cache_write','output','reasoning','pro_usd']
now = dict(zip(keys, values))
stamp = dt.datetime.now().astimezone().isoformat(timespec='seconds')
base = snapshot(opt.since)
print(stamp, 'Cumulative', json.dumps(now))
if base.exists():
    old = json.loads(base.read_text(encoding='utf-8'))
    delta = {k:round(now[k]-old['totals'][k], 6) for k in keys}
    if min(delta.values()) < 0:
        raise SystemExit('Counters decreased. Investigate deleted or reclassified sessions before comparing.')
    print('Since', old['at'], json.dumps(delta))
elif opt.since != 'baseline' or opt.save != 'baseline':
    raise SystemExit('Missing comparison snapshot: ' + str(base))
if opt.save:
    folder.mkdir(parents=True, exist_ok=True)
    with snapshot(opt.save).open('x', encoding='utf-8') as out:
        json.dump(dict(at=stamp, totals=now), out, indent=2)
