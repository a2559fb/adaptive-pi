"""ENV-K1 offline preflight only. SDK traffic terminates at the fixture. No user configuration."""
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
from k1_oracle import HERE, ROOT, SCRIPTS, check, digest, validate
from k1_ledger import Ledger
from k1_score import summarize

REFERENCE = '0e89f41fe3df53aea94738ab6047856b67f90fbd'
PUBLIC = ROOT/'experiments/data/v1.10/k1-preflight.json'
COMPLETE = [*SCRIPTS, 'mixed', 'exhaust']
STOP = [400, 503, 'cut', 'missing', 'sum', 'duplicate', 'foreign', 'badTool', 'outside', 'parameters', 'disabled', 'revoke']
NAMES = COMPLETE+STOP


def bindings():
    paths = [ROOT/'docs/v1.10-env-k1-plan.md', ROOT/'experiments/data/v1.10/i18-live.json']
    paths += [HERE/n for n in ['i12_sandbox.py', 'i16-cases.json', 'i16-project.mjs', 'i16-sim.mjs', 'i16-flight.mjs',
              'k1-cases.json', 'k1-work.mjs', 'k1-run.mjs', 'k1-sim.mjs', 'k1-check.mjs', 'k1_ledger.py', 'k1_score.py',
              'k1_oracle.py', 'audit_k1.py']]
    paths += [ROOT/'node_modules/@earendil-works'/file for file in ['pi-coding-agent/dist/core/model-runtime.js',
              'pi-coding-agent/dist/core/tools/read.js', 'pi-coding-agent/dist/core/tools/write.js',
              'pi-ai/dist/api/openai-responses.js', 'pi-ai/dist/api/openai-responses-shared.js']]
    paths.append(ROOT/'node_modules/openai/client.mjs')
    return {str(p.relative_to(ROOT)): digest(p) for p in paths}


def analyze(records, tmp=None):
    shapes = validate()
    check([r['name'] for r in records] == NAMES, 'coverage')
    complete, stops = [], []
    csv = ['script,attempt,bytes,hash']
    for rec in records:
        name, events = rec['name'], rec['events']
        attempts = [r for r in events if r['event'] == 'attempt']
        csv.extend(f"{name},{i},{r['bytes']},{r['hash']}" for i, r in enumerate(attempts))
        tree = tmp/str(name) if tmp else None
        if name in STOP:
            http = [r['status'] for r in events if r['event'] == 'http']
            end = [r for r in events if r['event'] == 'terminal']
            check(http == [name if type(name) is int else 200] and len(attempts) == 1 and
                  events[-1]['disposition'] == 'hold' and events[-1]['requests'] == 1 and
                  not any(r['event'] in ['finish','job','result'] for r in events), 'stop evidence')
            check(len(end) == (0 if name in (400, 503, 'cut') else 2 if name == 'duplicate' else 1), 'stop count')
            if tree:
                check(not list(tree.glob('*/report.csv')), 'unintended write')
            stops.append(dict(script=name, http=http[0], terminals=len(end), after=events[-1]['after']))
            continue
        ledger = Ledger(events, tree)
        rows = ledger.inspect()
        report = summarize(rows,ledger.clock)
        check(report['physical']['jobs']==ledger.jobs and report['physical']['usdE7']==ledger.spent, 'event vs projection')
        check(not any(c['passed'] for c in report['columns'].values()), 'one row not a delivery')
        if name in shapes:
            check(ledger.shapes == shapes[name], 'independent SDK encoding')
        n = sum('N' in r['parts'] for r in rows)
        check(len(ledger.files)==(0 if name=='exhaust' else 16+n) and ledger.spent==628*len(attempts), 'submissions')
        check(ledger.jobs=={'early':8, 'late':16, 'max':64}.get(name,0), 'job count')
        complete.append(dict(script=name,requests=len(attempts),splits=n,verifiedFiles=len(ledger.files),
                             jobs=ledger.jobs,inputRows=sum(e.get('rows',0) for e in events if e['event']=='result'),
                             resultBytes=sum(e['bytes'] for e in events if e['event']=='result')))
    packet = dict(study='ENV-K1 preflight', reference=REFERENCE, hashes=bindings(), model_requests=0, natural_tasks=0,
                  production_change=False, task_effect=None, complete=complete, stops=stops)
    return (json.dumps(packet, indent=2)+'\n').encode(), ('\n'.join(csv)+'\n').encode()


def collect(dest):
    os.umask(0o077)
    destination(dest)
    locked = bindings()
    with tempfile.TemporaryDirectory(prefix='env-k1-') as folder:
        tmp = Path(folder).resolve()
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin')
        reads = [tmp, HERE, ROOT/'package.json', ROOT/'node_modules']
        args = ['node', '--no-warnings', '--permission', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE/'k1-check.mjs'), '--fixtures']
        raw = subprocess.check_output(args, cwd=tmp, env=env, timeout=60)
        records = list(map(json.loads, raw.splitlines()))
        result, csv = analyze(records, tmp)
        check(locked == bindings(), 'source drift')
        if dest:
            saved = tmp/'verified'
            saved.mkdir()
            for i, line in enumerate(raw.splitlines()):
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
