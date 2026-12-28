"""Run with python tests/coord_cli.py. Isolated offline CLI regression."""
from pathlib import Path
import subprocess
import sys
import tempfile
import json
from concurrent.futures import ThreadPoolExecutor

script = Path(__file__).resolve().parents[1] / 'scripts/coord.py'
with tempfile.TemporaryDirectory() as tmp:
    subprocess.run(['git','init','-q'],cwd=tmp,check=True)
    def call(*args, ok=True, repo=tmp):
        p = subprocess.run([sys.executable,script,*args],cwd=repo,capture_output=True,text=True)
        if ok:
            assert not p.returncode, p.stderr
            return json.loads(p.stdout)
        assert p.returncode == 2, p
        return p.stderr
    call('init')
    call('init')
    def compete(i):
        p = subprocess.run([sys.executable,script,'start',str(i),'agent','abc','goal',
            'file:Tests/One.ts' if i else 'tests\\one.ts', 'migration:0110'],
            cwd=tmp,capture_output=True,text=True)
        return p.returncode
    with ThreadPoolExecutor(2) as pool:
        result = list(pool.map(compete,[0,1]))
    assert sorted(result)==[0,2]
    win = str(result.index(0))
    assert len(call('status'))==1
    assert 'already held' in call('start','b','agent','abc','goal','aaa','migration:0110',ok=False)
    assert 'already held' in call('start','partial','agent','abc','goal','tests/free.ts','migration:0110',ok=False)
    assert 'Unknown task' in call('show','partial',ok=False)
    assert [x['id'] for x in call('status')]==[win]
    call('start','free','agent','abc','goal','tests/free.ts')
    call('checkpoint','free','agent','done','abc','cleanup')
    call('start','b','agent','abc','goal','aaa')
    call('start','c','agent','abc','goal','ccc')
    d=call('start','d','agent','abc','goal','ddd')
    assert d['state']=='active'
    assert {x['id'] for x in call('status')}=={win,'b','c','d'}
    call('handoff',win,'agent','lead','abc','ready')
    call('checkpoint',win,'agent','done','abc','wrong owner',ok=False)
    call('checkpoint',win,'lead','blocked','abc','waiting')
    call('resume',win,'lead','tests/one.ts','def','resolved')
    call('finding',win,'lead','verified')
    call('decision',win,'lead','keep')
    call('checkpoint',win,'lead','done','def','passed')
    call('usage',win,'lead','event1','flash','15','3')
    call('usage',win,'lead','event1','flash','15','3',ok=False)
    item=call('show',win)
    assert not item['claims'] and item['task']['state']=='done'
    assert len(item['usage'])==len(item['findings'])==len(item['decisions'])==1
    assert item['cycles']==[] and item['reassessments']==[]
    assert item['task']['failed_cycles']==0 and not item['task']['reassessment_required']

    # Clean up the original active tasks before the failure-cycle scenario.
    call('checkpoint','b','agent','done','abc','cleanup')
    call('checkpoint','c','agent','done','abc','cleanup')

    # Failed implementation cycles, competing claim retention, handoff history,
    # explicit external blockers, reassessment gate and escape hatches.
    call('start','f','agent','abc','Failure study','tests/reassess.ts')
    assert 'already held' in call('start','intruder','agent','abc','take over',
                                  'tests/reassess.ts',ok=False)
    call('cycle','f','agent','failed','abc','implementation tests failed')
    assert 'already held' in call('start','intruder','agent','abc','take over',
                                  'tests/reassess.ts',ok=False)
    call('cycle','f','agent','blocked','abc','external service outage')
    f=next(x for x in call('status') if x['id']=='f')
    assert f['failed_cycles']==1 and f['blocked_cycles']==1
    assert f['failed_since_reassessment']==1 and not f['reassessment_required']
    call('checkpoint','f','agent','blocked','abc','waiting on one failed cycle')
    # External blockers do not count as failed implementation cycles.
    call('resume','f','agent','tests/reassess.ts','def','one failure only')
    call('cycle','f','agent','failed','def','second implementation failure')
    f=next(x for x in call('status') if x['id']=='f')
    assert f['failed_cycles']==2 and f['failed_since_reassessment']==2
    assert f['reassessment_required']
    contact=call('show','f')
    assert len(contact['claims'])==1 and not contact['reassessments']
    assert 'already held' in call('start','intruder','agent','abc','take over',
                                  'tests/reassess.ts',ok=False)
    assert 'Reassessment required' in call('checkpoint','f','agent','active','def','continue',ok=False)
    call('handoff','f','agent','lead','def','handoff after two failures')
    assert 'different owner' in call('cycle','f','agent','failed','def','old owner',ok=False)
    f=call('show','f')
    assert f['task']['owner']=='lead' and f['task']['failed_cycles']==2
    assert len(f['cycles'])==3 and len(f['claims'])==1
    call('checkpoint','f','lead','blocked','def','blocked for reassessment')
    f=call('show','f')
    assert f['task']['state']=='blocked' and not f['claims']
    assert 'Reassessment required' in call('resume','f','lead','tests/reassess.ts',
                                            'efg','resume too early',ok=False)
    call('reassess','f','lead','efg','Ship resumable ledger','two failed resume cycles',
         'smaller CLI gate','required gate and tests','deferred UI',
         'record failures and require reassessment','status shows gate and resume works')
    f=call('show','f')
    assert len(f['reassessments'])==1
    r=f['reassessments'][0]
    assert (r['objective'],r['evidence'],r['alternative'])==(
        'Ship resumable ledger','two failed resume cycles','smaller CLI gate')
    assert (r['required'],r['deferred'],r['approach'],r['acceptance'])==(
        'required gate and tests','deferred UI',
        'record failures and require reassessment','status shows gate and resume works')
    assert f['task']['reassessment_count']==1 and not f['task']['reassessment_required']
    assert f['task']['failed_since_reassessment']==0 and f['task']['failed_cycles']==2
    assert not f['claims'] and f['task']['state']=='blocked'
    call('resume','f','lead','tests/reassess.ts','fgh','after reassessment')
    f=call('show','f')
    assert f['task']['state']=='active' and len(f['claims'])==1
    # One new failure after reassessment needs no second reassessment yet.
    call('cycle','f','lead','failed','fgh','new failure after reassessment')
    f=next(x for x in call('status') if x['id']=='f')
    assert f['failed_cycles']==3 and f['failed_since_reassessment']==1
    assert not f['reassessment_required']
    call('checkpoint','f','lead','blocked','fgh','external blocker after reassessment')
    call('resume','f','lead','tests/reassess.ts','ghi','one post-reassessment failure')
    call('checkpoint','f','lead','done','ghi','honest completion')

    # Blocked external dependencies alone never require reassessment.
    call('start','ext','agent','abc','External only','tests/ext.ts')
    call('cycle','ext','agent','blocked','abc','dependency down')
    call('cycle','ext','agent','blocked','def','dependency still down')
    e=next(x for x in call('status') if x['id']=='ext')
    assert e['blocked_cycles']==2 and e['failed_cycles']==0
    assert not e['reassessment_required'] and len(call('show','ext')['claims'])==1
    call('checkpoint','ext','agent','blocked','def','waiting on external')
    call('resume','ext','agent','tests/ext.ts','efg','dependency restored')

    # Cancellation and honest completion are never blocked by the new gate.
    call('start','cancel','agent','abc','Cancel after failures','tests/cancel.ts')
    call('cycle','cancel','agent','failed','abc','first failure')
    call('cycle','cancel','agent','failed','def','second failure')
    call('checkpoint','cancel','agent','cancelled','def','honest cancellation')
    c=call('show','cancel')
    assert c['task']['state']=='cancelled' and not c['claims']
    assert c['task']['reassessment_required']
    call('start','finish','agent','abc','Finish after failures','tests/finish.ts')
    call('cycle','finish','agent','failed','abc','first failure')
    call('cycle','finish','agent','failed','def','second failure')
    call('checkpoint','finish','agent','done','def','honest completion')
    d=call('show','finish')
    assert d['task']['state']=='done' and not d['claims']
    assert d['task']['reassessment_required']

# Backward compatibility: a board created with the legacy schema keeps its rows
# and gains cycle/reassessment storage without an explicit init or migration.
with tempfile.TemporaryDirectory() as legacy:
    subprocess.run(['git','init','-q'],cwd=legacy,check=True)
    import sqlite3
    board=Path(legacy)/'.git'/'local-coordination'/'board.sqlite3'
    board.parent.mkdir()
    conn=sqlite3.connect(board)
    try:
        conn.executescript("""
        CREATE TABLE tasks(id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL,
         base TEXT NOT NULL, state TEXT NOT NULL, updated TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE claims(resource TEXT PRIMARY KEY, task TEXT NOT NULL);
        CREATE TABLE decisions(id INTEGER PRIMARY KEY, task TEXT NOT NULL,
         note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE findings(id INTEGER PRIMARY KEY, task TEXT NOT NULL,
         note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE checkpoints(id INTEGER PRIMARY KEY, task TEXT NOT NULL,
         owner TEXT NOT NULL, state TEXT NOT NULL, revision TEXT NOT NULL,
         note TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE usage(event TEXT PRIMARY KEY, task TEXT NOT NULL, provider TEXT NOT NULL,
         tokens INTEGER, usd_micros INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
        INSERT INTO tasks(id,owner,goal,base,state) VALUES('old','agent','legacy goal','abc','active');
        INSERT INTO claims VALUES('file:old.ts','old');
        INSERT INTO checkpoints(task,owner,state,revision,note)
         VALUES('old','agent','active','abc','legacy checkpoint');
        """)
        conn.commit()
    finally:
        conn.close()
    assert board.is_file()
    def old(*args, ok=True):
        p=subprocess.run([sys.executable,script,*args],cwd=legacy,capture_output=True,text=True)
        if ok:
            assert not p.returncode, p.stderr
            return json.loads(p.stdout)
        assert p.returncode==2, p
        return p.stderr
    s=old('status')
    assert len(s)==1 and s[0]['id']=='old' and s[0]['resources']=='file:old.ts'
    assert s[0]['failed_cycles']==0 and not s[0]['reassessment_required']
    o=old('show','old')
    assert o['cycles']==[] and o['reassessments']==[]
    assert len(o['checkpoints'])==1 and o['checkpoints'][0]['note']=='legacy checkpoint'
    old('cycle','old','agent','failed','def','legacy-row failure')
    old('cycle','old','agent','failed','efg','second legacy-row failure')
    old('checkpoint','old','agent','blocked','efg','waiting')
    assert 'Reassessment required' in old('resume','old','agent','old.ts','fgh','blocked',ok=False)
    old('reassess','old','agent','fgh','obj','ev','alt','req','def','appr','ok')
    old('resume','old','agent','old.ts','ghi','resumed')
    assert old('show','old')['task']['failed_cycles']==2

print('PASS: concurrent exclusion, atomic rollback, no worker cap, handoff, resume, notes, usage deduplication, failure cycles, reassessment gate, legacy schema')
