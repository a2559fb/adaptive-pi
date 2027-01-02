"""ENV-K3 offline preflight only. SDK traffic terminates at the fixture. No user configuration."""
import argparse
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import destination, retain
from k3_oracle import HERE, ROOT, SCRIPTS, check, digest, validate
from k3_ledger import Ledger
from k3_score import summarize
from k3_witness import inspect
from k3_oracle import SCHEDULE, compact, batch, shape

REFERENCE = '7deb59612c77fdcc7d7bffd2615722eeb8c2901a'
PUBLIC = ROOT/'experiments/data/v1.10/k3-preflight.json'
COMPLETE = [*SCRIPTS, 'mixed', 'exhaust']
STOP = [400, 503, 'cut', 'missing', 'sum', 'duplicate', 'foreign', 'badTool', 'outside', 'parameters', 'revoke']
PARTIAL = ['partial', 'abort', 'deadline']
NAMES = COMPLETE+STOP+PARTIAL


def bindings():
    paths = [ROOT/'docs/v1.10-env-k3-plan.md', ROOT/'experiments/data/v1.10/k2-live.json']
    paths += [HERE/n for n in ['i12_sandbox.py', 'i16-cases.json', 'i16-project.mjs', 'i16-sim.mjs', 'i16-flight.mjs',
              'k3-cases.json', 'k3-work.mjs', 'k3-run.mjs', 'k3-sim.mjs', 'k3-check.mjs', 'k3_ledger.py', 'k3_score.py', 'k3_witness.py',
              'k3_oracle.py', 'audit_k3.py']]
    paths += [ROOT/'node_modules/@earendil-works'/file for file in ['pi-coding-agent/dist/core/model-runtime.js',
              'pi-coding-agent/dist/core/tools/read.js', 'pi-coding-agent/dist/core/tools/write.js',
              'pi-ai/dist/api/openai-responses.js', 'pi-ai/dist/api/openai-responses-shared.js']]
    paths.append(ROOT/'node_modules/openai/client.mjs')
    return {str(p.relative_to(ROOT)): digest(p) for p in paths}


def analyze(records):
    shapes = validate()
    check([r['name'] for r in records] == NAMES, 'coverage')
    complete, stops, interrupted, costs = [], [], [], {}
    csv = ['script,attempt,bytes,hash']
    for rec in records:
        name, events = rec['name'], rec['events']
        attempts = [r for r in events if r['event'] == 'attempt']
        csv.extend(f"{name},{i},{r['bytes']},{r['hash']}" for i, r in enumerate(attempts))
        proof = rec['proof']
        if name in PARTIAL:
            ledger = Ledger(events)
            ledger.cell(0,'D')
            check(ledger.take('open')['arm']=='M', 'active cell')
            frame,action = ledger.request(0,'M',[],ledger.clock)
            check(action['outcome']=='query' and frame['batch']==['A4'], 'incomplete group')
            ledger.result(0,'A4',0,0,[])
            check(ledger.take('start')['ordinal']==3 and len(attempts)==4, 'last ordinal')
            pending = ledger.take('attempt')
            check(all(pending[k]==v for k,v in shape(0,'M',[['A4']]).items()), 'pending bytes')
            status = 124 if name=='deadline' else 17
            if name!='deadline':
                if name=='partial':
                    check(ledger.take('http')['status']==503,'failure')
                sdk = ledger.take('sdk')
                check(sdk['stop']=='error' and sdk['vector']==[0]*6, 'placeholder')
                last = ledger.take('stop')
                check(last['requests']==4 and last['disposition']=='hold' and last['spent']==3*628, 'hold')
            check(ledger.pos==len(events), 'no late settlement')
            check(proof==dict(status=status,directories=2,closed=1,sources=16,files=ledger.files), 'witness on nonzero')
            http = [e['status'] for e in events if e['event']=='http']
            interrupted.append(dict(script=name,status=status,directories=2,closed=1,verifiedFiles=1,http=http))
            continue
        if name in STOP:
            http = [r['status'] for r in events if r['event'] == 'http']
            end = [r for r in events if r['event'] == 'terminal']
            check(http == [name if type(name) is int else 200] and len(attempts) == 1 and
                  events[-1]['disposition'] == 'hold' and events[-1]['requests'] == 1 and
                  not any(r['event'] in ['finish','job','result'] for r in events), 'stop evidence')
            check(len(end) == (0 if name in (400, 503, 'cut') else 2 if name == 'duplicate' else 1), 'stop count')
            check(proof==dict(status=0,directories=1,closed=0,sources=8,files=[]),'unexpected write')
            stops.append(dict(script=name,http=http[0],terminals=len(end),after=events[-1]['after']))
            continue
        ledger = Ledger(events)
        rows = ledger.inspect(proof)
        report = summarize(rows,ledger.clock)
        check(sum(c['jobs'] for c in report['columns'].values())==ledger.jobs and
              sum(c['usdE7'] for c in report['columns'].values())==ledger.spent,'physical')
        check(not any(c['passed'] for c in report['columns'].values()),'incomplete files')
        if name in shapes:
            check(ledger.shapes==shapes[name], 'independent SDK encoding')
            costs[name] = [sum(fr['bytes'] for fr in r['frames']) for r in rows]
        check(len(ledger.files)==(0 if name=='exhaust' else 16) and ledger.spent==628*len(attempts),'files and usage')
        check(ledger.jobs==sum(k[0] in 'AB' for p,_ in SCHEDULE for s in SCRIPTS.get(name,[]) for k in batch(p,s)), 'job count')
        for row in rows:
            script = ['L']*3 if name=='exhaust' else SCRIPTS.get(name,[])
            check([f['batch'] for f in row['frames'][:-1]]==[batch(row['p'],s) for s in script], 'script')
        complete.append(dict(script=name,requests=len(attempts),jobs=ledger.jobs,verifiedFiles=len(ledger.files),
                             resultBytes=sum(e['bytes'] for e in events if e['event']=='result')))
    packet = dict(study='ENV-K3 preflight',reference=REFERENCE,hashes=bindings(),model_requests=0,natural_tasks=0,
                  production_change=False,task_effect=None,complete=complete,stops=stops,interrupted=interrupted,
                  cells=SCHEDULE,wireBytes=costs)
    return (json.dumps(packet,indent=2)+'\n').encode(), ('\n'.join(csv)+'\n').encode()


def collect(dest):
    os.umask(0o077)
    destination(dest)
    locked = bindings()
    with tempfile.TemporaryDirectory(prefix='env-k3-') as folder:
        tmp = Path(folder).resolve()
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin')
        reads = [tmp, HERE, ROOT/'package.json', ROOT/'node_modules']
        args = ['node', '--no-warnings', '--permission', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE/'k3-check.mjs'), '--fixtures']
        records = []
        for mode in ['--fixtures', *PARTIAL]:
            cmd = [*args[:-1],mode]
            if mode=='deadline':
                cmd = ['timeout','-k','1s','5s',*cmd]
            worker = subprocess.run(cmd,cwd=tmp,env=env,stdout=subprocess.PIPE,timeout=60)
            records_here = ([json.loads((tmp/'pending.json').read_bytes())] if mode=='deadline' else
                            list(map(json.loads,worker.stdout.splitlines())))
            for rec in records_here:
                check(rec['name'] in NAMES,'script')
                rec['proof'] = inspect(tmp/str(rec['name']),rec['events'],worker.returncode)
            check(worker.returncode==(124 if mode=='deadline' else 17 if mode in PARTIAL else 0),'worker status')
            records.extend(records_here)
        result,csv = analyze(records)
        check(locked == bindings(), 'source drift')
        if dest:
            saved = tmp/'verified'
            saved.mkdir()
            for i,line in enumerate(compact(r).encode() for r in records):
                with (saved/f'{i}.json.gz').open('xb') as out:
                    out.write(gzip.compress(line, mtime=0))
            (saved/'audit.csv').write_bytes(csv)
            retain(saved, dest, result, len(NAMES))
        return result


def verify(folder):
    check(not folder.is_symlink(), 'symlink')
    names = {'audit.csv', 'result.json'} | {f'{i}.json.gz' for i in range(len(NAMES))}
    check({f.name for f in folder.iterdir()} == names | {'SHA256SUMS'} and
          all(f.is_file() and not f.is_symlink() for f in folder.iterdir()), 'archive files')
    for line in (folder/'SHA256SUMS').read_text().splitlines():
        h, f = line.split('  ')
        check(f in names and h == digest(folder/f), 'archive digest')
        names.remove(f)
    check(not names, 'incomplete manifest')
    records = [json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes())) for i in range(len(NAMES))]
    result, csv = analyze(records)
    check(result == PUBLIC.read_bytes() == (folder/'result.json').read_bytes() and csv == (folder/'audit.csv').read_bytes(), 'rebuild')
    print('verified synthetic preflight:', len(records), 'scripts')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--retain', type=Path)
    mode.add_argument('--saved', type=Path)
    args = parser.parse_args()
    if args.saved:
        verify(args.saved)
    else:
        sys.stdout.buffer.write(collect(args.retain))
