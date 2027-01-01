"""ENV-I17 offline preflight only. SDK traffic terminates at the fixture. No user configuration."""
import argparse
from copy import deepcopy
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import destination, retain
from i17_oracle import CASES, HERE, ROOT, check, digest, execute, validate
from i17_ledger import Ledger, grade

REFERENCE = '9720c1e949b76f7ea28f5d78a483415b6ca41506'
PUBLIC = ROOT/'experiments/data/v1.10/i17-preflight.json'
COMPLETE = ['early', 'late', 'independent', 'last', 'text', 'invalid', 'readOnly']
STOP = [400, 503, 'cut', 'foreign', 'sum', 'missing', 'duplicate', 'badTool', 'outside', 'revoke']
NAMES = COMPLETE+STOP


def bindings():
    paths = [ROOT/'docs/v1.10-env-i17-plan.md', ROOT/'experiments/data/v1.10/i16.json']
    paths += [HERE/n for n in ['i12_sandbox.py', 'i16-cases.json', 'i16-project.mjs', 'i16-sim.mjs', 'i16-flight.mjs',
              'i17-cases.json', 'i17-work.mjs', 'i17-run.mjs', 'i17-sim.mjs', 'i17-check.mjs', 'i17_ledger.py',
              'i17_oracle.py', 'audit_i17.py']]
    paths += [ROOT/'node_modules/@earendil-works'/file for file in ['pi-coding-agent/dist/core/model-runtime.js',
              'pi-coding-agent/dist/core/tools/read.js', 'pi-coding-agent/dist/core/tools/write.js',
              'pi-ai/dist/api/openai-responses.js', 'pi-ai/dist/api/openai-responses-shared.js']]
    paths.append(ROOT/'node_modules/openai/client.mjs')
    return {str(p.relative_to(ROOT)): digest(p) for p in paths}


def tamper(data):
    def event(x, name):
        return next(r for r in x if r['event'] == name)

    changes = [lambda x: event(x, 'start').update(ordinal=1), lambda x: event(x, 'attempt').update(hash='bad'),
               lambda x: event(x, 'split').update(event='finish'), lambda x: next(r for r in x if r.get('replay')).update(replay=False),
               lambda x: event(x, 'mount')['reads'][0].__setitem__(1, 0), lambda x: event(x, 'http').update(status=400),
               lambda x: event(x, 'terminal').update(identity=False), lambda x: event(x, 'terminal')['vector'].__setitem__(4, 0),
               lambda x: event(x, 'sdk')['vector'].__setitem__(0, 0), lambda x: event(x, 'settled').update(usdE7=0),
               lambda x: event(x, 'finish')['artifact'].update(content='[rules]'), lambda x: x.pop(-2),
               lambda x: x.insert(4, deepcopy(x[4])), lambda x: x[-1].update(requests=54),
               lambda x: next(q for q in x if q.get('arm') == 'Y').update(arm='X')]
    for index, change in enumerate(changes):
        altered = deepcopy(data)
        change(altered)
        check(altered != data, f'ineffective mutation {index}')
        try:
            Ledger(altered).inspect()
        except (ValueError, KeyError):
            continue
        raise ValueError(f'accepted changed evidence {index}')
    return len(changes)


def grade_controls():
    # Manufactured outcomes, independent of the observed streams. The scorer must detect
    # opposed contracts, a swapped answer, a lost control, and a shared no-read result.
    samples = []
    for p, case in enumerate(CASES):
        mapping = {tuple(execute(p, [a, b])): [a, b] for a in (0, 1) for b in (0, 1)}
        x, y = [mapping[tuple(v)] for v in case['test']]
        samples.append({k: dict(cost=dict(requests=1), outcome='split' if k == 'P' else 'written', choice=choice)
                        for k, choice in zip('PNXY', (None, x, x, y), strict=True)})
    rows = grade(samples)
    check([r['dual'] for r in rows] == [True]*4+[False]*2 and
          [r['delta'] for r in rows] == [[0, 1]]*4+[[0, 0]]*2, 'opposite worlds')
    shared = grade([{'P': parts['N']} for parts in samples])
    check(all(not r['dual'] and r['delta'] == [0, 0] for r in shared), 'shared write')
    for parts in samples:
        parts['X'], parts['Y'] = parts['Y'], parts['X']
    samples[-1]['Y'] = dict(cost={}, outcome='noWrite', choice=None)
    rows = grade(samples)
    check(not any(r['dual'] for r in rows) and [r['delta'] for r in rows] == [[-1, 0]]*4+[[0, 0], [0, -1]], 'swapped')


def analyze(records, tmp=None):
    shapes = validate()
    grade_controls()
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
                  not any(r['event'] in ['finish', 'mount', 'split'] for r in events), 'stop evidence')
            check(len(end) == (0 if name in (400, 503, 'cut') else 2 if name == 'duplicate' else 1), 'stop count')
            if tree:
                check(not list(tree.glob('*/rules.ini')), 'unintended write')
            stops.append(dict(script=name, http=http[0], terminals=len(end), after=events[-1]['after']))
            continue
        ledger = Ledger(events, tree)
        projects = ledger.inspect()
        rows = grade(projects)
        check(all(row['delta'] == [0, 0] and not row['dual'] for row in rows), 'constant answers must not score gains')
        if name in shapes:
            check(shapes[name] == ledger.frames, 'independent requests')
        splits = sum(len(x) > 1 for x in projects)
        written = sum(s['outcome'] == 'written' for parts in projects for s in parts.values())
        physical = ledger.physical
        logical = sum(arm['cost']['requests'] for row in rows for arm in row['full'].values())
        shared = sum(parts['P']['cost']['requests'] for parts in projects)
        check(logical == physical['requests']+2*shared and physical['usdE7'] == 628*physical['requests'], 'charging')
        check(splits == (6 if name in ('early', 'late', 'last') else 0) and
              written == (6+2*splits if name in shapes else 0), 'submission')
        complete.append(dict(script=name, splitProjects=splits, verifiedFiles=written, requests=physical['requests'],
                             shared=shared, summedPaths=logical, objects=physical['objects'], remounted=physical['remounted'],
                             bytes=physical['bodyBytes']))
    packet = dict(study='ENV-I17 preflight', reference=REFERENCE, hashes=bindings(), model_requests=0, natural_tasks=0,
                  production_change=False, task_effect=None, complete=complete, stops=stops,
                  mutationsRejected=tamper(records[1]['events']))
    return (json.dumps(packet, indent=2)+'\n').encode(), ('\n'.join(csv)+'\n').encode()


def collect(dest):
    os.umask(0o077)
    destination(dest)
    locked = bindings()
    with tempfile.TemporaryDirectory(prefix='env-i17-') as folder:
        tmp = Path(folder).resolve()
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin')
        reads = [tmp, HERE, ROOT/'package.json', ROOT/'node_modules']
        args = ['node', '--no-warnings', '--permission', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE/'i17-check.mjs'), '--fixtures']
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
