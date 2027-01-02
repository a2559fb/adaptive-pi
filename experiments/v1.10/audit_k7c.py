"""Offline-only: re-run the registered receiver and enumerate the observations it cannot skip."""
import argparse
import csv
import gzip
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent))
from i12_sandbox import destination, retain
from k7_ledger import Ledger
from k7_live_verify import bindings as baseline
from k7_oracle import HERE, ROOT, SCHEDULE, check, compact, digest, validate
from k7_witness import inspect
from k7c_worlds import PLAN, evaluate, world
from k7c_bounds import report

REF = 'ca32cd3c31e4869409a81366ff6c66931e17b62b'
PUBLIC = ROOT/'experiments/data/v1.10/k7c.json'
SIZE = 1+8+len(PLAN['changes'])


def bindings():
    src = [ROOT/'docs/v1.10-env-k7c-plan.md',ROOT/'experiments/data/v1.10/k7-live.json']
    src.extend(HERE/k for k in ['k7c-cases.json','k7c-host.mjs','k7c-solve.mjs','k7c-views.mjs',
                                'k7c_bounds.py','k7c_worlds.py','audit_k7c.py'])
    return baseline() | {str(p.relative_to(ROOT)):digest(p) for p in src}


def node(tmp, entry):
    allowed = [tmp, ROOT/'node_modules',ROOT/'package.json',HERE]
    args = ['node','--no-warnings','--permission',*[f'--allow-fs-read={x}' for x in allowed]]
    if entry=='k7c-host.mjs':
        args.append(f'--allow-fs-write={tmp}')
    env = dict(HOME=str(tmp),TMPDIR=str(tmp),PI_OFFLINE='1',LANG='C.UTF-8',TZ='UTC',PATH='/usr/bin:/bin')
    return dict(args=args+[str(HERE/entry)],env=env,cwd=tmp)


def observe(tmp, sources):
    request = compact(dict(worlds=sources,plans={a:PLAN[a] for a in 'PF'})).encode()
    out = subprocess.check_output(**node(tmp,'k7c-views.mjs'),input=request,timeout=30)
    return list(map(json.loads,out.splitlines()))


def witness(tmp):
    worker = node(tmp,'k7c-host.mjs')
    worker['args'] = ['timeout','-k','2s','60s',*worker['args']]
    rc = subprocess.run(**worker,stdout=subprocess.DEVNULL).returncode
    path = tmp/'events.jsonl'
    check(not path.is_symlink() and path.is_file() and path.stat().st_nlink==1, 'journal')
    events = list(map(json.loads,path.read_bytes().splitlines()))
    disk = inspect(tmp/'cells',events,rc)
    check(rc==0, 'interrupted scripted delivery')
    return dict(events=events,disk=disk)


def host(record, observations):
    events, disk = record['events'], record['disk']
    ledger = Ledger(events)
    rows = ledger.inspect(disk)
    check(len(ledger.shapes)==30 and ledger.spent==30*628, 'scripted accounting')
    check(len(events)==sum(7*len(row['frames'])+2+len(PLAN[row['arm']][row['p']]) for row in rows)
          +ledger.jobs+1, 'unexpected execution')
    outcomes = []
    for (p,a),r in zip(SCHEDULE,rows,strict=True):
        actions = PLAN[a][p]
        frames = r['frames']
        check([f['batch'] for f in frames]==([actions,[]] if actions else [[]]) and
              all(f['usage']==[10,5,4,None,15,1] for f in frames), 'script')
        outcomes.append(dict(p=p,arm=a,plan=actions,frames=len(frames),wireBytes=sum(f['bytes'] for f in frames),
                             jobs=len(r['jobMicros']),jobRows=0,resultBytes=0,values=r['values'],fileBytes=r['fileBytes']))
    active, index = None, 0
    for e in events:
        if e['event']=='open':
            active = outcomes[index]
            index += 1
        elif e['event']=='result':
            active['jobRows'] += e.get('rows',0)
            active['resultBytes'] += e['bytes']
        elif e['event']=='finish':
            value = observations[active['p']]['arms'][active['arm']]['content']
            check(e['artifact']['content']==value, 'actual file vs received projection')
            active = None
    check(ledger.jobs==sum(r['jobs'] for r in outcomes), 'implicit job')
    return outcomes


def table(result):
    out = StringIO()
    w = csv.writer(out,lineterminator='\n')
    w.writerow('kind index p arm changed actions passed attempts oldBytes wireBytes jobs reached'.split())
    for i,r in enumerate(result['rows']):
        c, entry = r['witness'],r['actual']
        w.writerow(['original',i,r['p'],r['arm'],None,'+'.join(entry['plan']),r['firstPass'],entry['frames'],
                    c['oldBytes'],c['wireBytes'],c['jobs'],r['reached']])
    for i,r in enumerate(result['neighbors']):
        for a in 'PF':
            w.writerow(['variant',i,r['p'],a,r['changed'],'+'.join(r['delta'][a]),r['passed'][a],None,None,None,None,None])
    return out.getvalue().encode()


def analyze(sources, records):
    first,*obs = records
    variants,checks = evaluate(sources,obs)
    outcomes = host(first,obs)
    data = report(variants,checks,outcomes)
    packet = dict(study='ENV-K7C',reference=REF,hashes=bindings(),model_requests=0,external_transmissions=0,
                  production_change=False,natural_tasks=0,scripted=True,baseProjects=8,
                  memoryAttempts=sum(c['frames'] for c in outcomes),verifiedFiles=len(first['disk']['files']),
                  mountedSources=first['disk']['sources'],**data)
    return (json.dumps(packet,indent=2)+'\n').encode(),table(packet)


def collect(dest=None,saved=None):
    os.umask(0o077)
    destination(dest)
    locks = bindings()
    validate()
    sources = [world(j) for j in range(SIZE-1)]
    with tempfile.TemporaryDirectory(prefix='env-k7c-') as root:
        tmp = Path(root).resolve()
        if saved is None:
            records = [witness(tmp),*observe(tmp,sources)]
        else:
            records = archived(saved)
        public, audit = analyze(sources,records)
        check(locks==bindings(), 'source changed')
        if saved is not None:
            check(public==PUBLIC.read_bytes()==(saved/'result.json').read_bytes() and
                  audit==(saved/'audit.csv').read_bytes(), 'private replay')
        if dest:
            folder = tmp/'verified'
            folder.mkdir(mode=0o700)
            for j,record in enumerate(records):
                with (folder/f'{j}.json.gz').open('xb') as f:
                    f.write(gzip.compress(compact(record).encode(),mtime=0))
            (folder/'audit.csv').write_bytes(audit)
            retain(folder,dest,public,SIZE)
        return public


def archived(folder):
    files = {f'{j}.json.gz' for j in range(SIZE)} | {'audit.csv','result.json'}
    check(not folder.is_symlink() and {p.name for p in folder.iterdir()}==files | {'SHA256SUMS'} and
          all(not p.is_symlink() and p.is_file() and p.stat().st_nlink==1 for p in folder.iterdir()), 'evidence')
    for line in (folder/'SHA256SUMS').read_text().splitlines():
        h,name = line.split('  ')
        check(name in files and digest(folder/name)==h,'integrity')
        files.remove(name)
    check(not files,'incomplete manifest')
    return [json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes())) for i in range(SIZE)]


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    opt = parser.add_mutually_exclusive_group()
    opt.add_argument('--retain',type=Path)
    opt.add_argument('--saved',type=Path)
    args = parser.parse_args()
    raw = collect(args.retain,args.saved)
    if args.saved:
        d = json.loads(raw)
        print('saved',d['decision'],d['verifiedFiles'],'verified files; new no-detail paths',d['newNoOld'])
    else:
        sys.stdout.buffer.write(raw)
