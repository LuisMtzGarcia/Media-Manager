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
    def call(*args, ok=True):
        p = subprocess.run([sys.executable,script,*args],cwd=tmp,capture_output=True,text=True)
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
    call('start','b','agent','abc','goal','aaa')
    call('start','c','agent','abc','goal','ccc')
    assert 'Three active' in call('start','d','agent','abc','goal','ddd',ok=False)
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
    print('PASS: concurrent exclusion, atomic rollback, cap, handoff, resume, notes, usage deduplication')
