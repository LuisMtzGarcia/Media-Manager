"""Media Manager's local task ledger. Run with --help. Python 3.10+."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL, base TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('active','blocked','done','cancelled')),
 updated TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS claims(
 resource TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id));
CREATE TABLE IF NOT EXISTS decisions(
 id INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
 note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS findings(
 id INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
 note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS checkpoints(
 id INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
 owner TEXT NOT NULL, state TEXT NOT NULL, revision TEXT NOT NULL,
 note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS usage(
 event TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
 provider TEXT NOT NULL, tokens INTEGER CHECK(tokens>=0),
 usd_micros INTEGER CHECK(usd_micros>=0), created TEXT DEFAULT CURRENT_TIMESTAMP);
"""

def location():
    root = subprocess.check_output(
        ['git','rev-parse','--path-format=absolute','--git-common-dir'], text=True
    ).strip()
    return Path(root) / 'local-coordination' / 'board.sqlite3'

def resource(raw):
    key = raw.strip().replace('\\','/').casefold()
    if key.startswith('file:'):
        key = key[5:]
    if ':' in key:
        if not re.fullmatch(r'[a-z][a-z0-9-]*:[a-z0-9_.-]+', key):
            raise ValueError('Use relative file names or namespace:key.')
        return key
    if any(p in ('','.','..') or p.endswith((' ','.')) for p in key.split('/')):
        raise ValueError('Use exact repo-relative file paths.')
    return 'file:' + key

def rows(db, sql, *params):
    return [dict(r) for r in db.execute(sql, params)]

def run(db, a):
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('BEGIN IMMEDIATE' if a.cmd not in ('status','show') else 'BEGIN')
    if a.cmd == 'status':
        return rows(db, """SELECT t.*,group_concat(c.resource) resources FROM tasks t
          LEFT JOIN claims c ON c.task=t.id WHERE t.state IN ('active','blocked')
          GROUP BY t.id ORDER BY t.updated DESC""")
    task = db.execute('SELECT * FROM tasks WHERE id=?',(a.task,)).fetchone()
    if a.cmd == 'show':
        if not task:
            raise ValueError('Unknown task')
        return {'task':dict(task), **{table:rows(db,
            f'SELECT * FROM {table} WHERE task=? ORDER BY rowid DESC LIMIT 10', a.task)
            for table in ('claims','decisions','findings','checkpoints','usage')}}
    if a.cmd == 'start':
        if task:
            raise ValueError('Existing task. Use show or resume.')
        db.execute("INSERT INTO tasks(id,owner,goal,base,state) VALUES(?,?,?,?,'active')",
                   (a.task,a.owner,a.goal,a.base))
    else:
        if not task or task['owner'] != a.owner:
            raise ValueError('Unknown task or different owner')
        if a.cmd == 'usage':
            db.execute('INSERT INTO usage(event,task,provider,tokens,usd_micros) VALUES(?,?,?,?,?)',
                       (a.event,a.task,a.provider,a.tokens,a.micros))
            return {'recorded':a.event}
        if task['state'] not in ('blocked','active'):
            raise ValueError('Closed task')
        if a.cmd == 'resume':
            if task['state'] != 'blocked':
                raise ValueError('Only blocked tasks resume')
            db.execute("UPDATE tasks SET state='active' WHERE id=?",(a.task,))
        elif a.cmd in ('finding','decision'):
            db.execute(f'INSERT INTO {a.cmd}s(task,note) VALUES(?,?)',(a.task,a.note))
        elif a.cmd == 'handoff':
            db.execute('UPDATE tasks SET owner=? WHERE id=?',(a.new_owner,a.task))
        elif a.cmd == 'checkpoint':
            if a.state=='active' and task['state']=='blocked':
                raise ValueError('Resume and reacquire resources first')
            db.execute('UPDATE tasks SET state=? WHERE id=?',(a.state,a.task))
            if a.state != 'active':
                db.execute('DELETE FROM claims WHERE task=?',(a.task,))
    if a.cmd in ('start','resume'):
        if db.execute("SELECT count(*) FROM tasks WHERE state='active'").fetchone()[0]>3:
            raise ValueError('Three active assignments already registered')
        for key in sorted(set(map(resource,a.resources))):
            existing = db.execute('SELECT task FROM claims WHERE resource=?',(key,)).fetchone()
            if existing:
                raise ValueError(f'{key} already held by {existing[0]}')
            db.execute('INSERT INTO claims VALUES(?,?)',(key,a.task))
    if a.cmd in ('checkpoint','handoff','start','resume'):
        db.execute("""INSERT INTO checkpoints(task,owner,state,revision,note)
          SELECT id,owner,state,?,? FROM tasks WHERE id=?""",
          (getattr(a,'revision',None) or getattr(a,'base',None) or task['base'],
           getattr(a,'note',None) or a.cmd,a.task))
    db.execute('UPDATE tasks SET updated=CURRENT_TIMESTAMP WHERE id=?',(a.task,))
    return dict(db.execute('SELECT * FROM tasks WHERE id=?',(a.task,)).fetchone())

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest='cmd',required=True)
    for name in 'init status show start resume checkpoint finding decision handoff usage'.split():
        p = subs.add_parser(name)
        if name in ('init','status'):
            continue
        p.add_argument('task')
        if name == 'show':
            continue
        p.add_argument('owner')
        if name == 'start':
            p.add_argument('base')
            p.add_argument('goal')
        if name in ('start','resume'):
            p.add_argument('resources',nargs='+')
        if name == 'handoff':
            p.add_argument('new_owner')
        if name == 'checkpoint':
            p.add_argument('state',choices=['active','blocked','done','cancelled'])
        if name in ('checkpoint','handoff','resume'):
            p.add_argument('revision')
        if name in ('checkpoint','finding','decision','handoff','resume'):
            p.add_argument('note')
        if name == 'usage':
            for arg in ('event','provider'):
                p.add_argument(arg)
            p.add_argument('tokens',type=int)
            p.add_argument('micros',type=int)
    a = parser.parse_args()
    for value in vars(a).values():
        if isinstance(value,str) and (not value.strip() or len(value)>500):
            parser.error('Use short nonempty values (max 500 characters)')
    path = location()
    if a.cmd == 'init':
        path.parent.mkdir(exist_ok=True)
    elif not path.is_file():
        parser.error('Run init once in this repository')
    try:
        with sqlite3.connect(path,timeout=5) as db:
            if a.cmd == 'init':
                db.executescript(SCHEMA)
                result = {'ready':True}
            else:
                result = run(db,a)
        print(json.dumps(result,ensure_ascii=True))
    except (sqlite3.Error,ValueError) as exc:
        parser.error(str(exc))

if __name__ == '__main__':
    main()
