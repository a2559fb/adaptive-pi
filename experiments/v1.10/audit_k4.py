"""ENV-K4. Offline only. Do not apply external patches or use an existing workspace."""
import argparse
import csv
import gzip
from io import StringIO
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, SDK, check, digest, run
from k4_replay import ARMS, BASE, CASES, fingerprint, hashes, replay
from k4_witness import inspect, safe_file

REFERENCE = '40e677f2e827ac12504e5918e94c6daf2189f531'
PUBLIC = ROOT / 'experiments/data/v1.10/k4.json'
ADDR = '.adaptive-pi/artifacts/agent-' + 'x'*36 + '.patch'


def bindings():
    paths = {
        'docs/v1.10-env-k4-plan.md': '143b66c2ece292aaf7c62a4adffdc386f0c82036f5df5ae3077197e6212ed9ad',
        'experiments/v1.10/k4-cases.json': 'bc18efa27326d0afaebb848cc7710a99b1fde0435842e31357dfb6a4f90d53a1',
        'experiments/v1.10/i12_sandbox.py': '11e64613c16476061883210a0445db38dde4983370849874e2401643a10b6258',
        'src/adapters/pi-session.ts': '4e4f8f8c4102c5e6', 'src/tools/agents.ts': '42baba9fed590d6c',
        'src/context/context-pack.ts': '3b55d167c9173d1c', 'src/runtime/agent-manager.ts': '30c03e508daed21d',
        'src/runtime/paths.ts': '87fcf877fac38af1', 'src/runtime/worktree.ts': '8aeb9b5795bf2f07',
        'src/memory/store.ts': '208d0b0d94b0521e', 'src/memory/indexing.ts': 'c0bb6d0bc984e1a7',
        'src/extension.ts': 'e081b56eacd844ff',
        SDK+'/dist/core/agent-session.js': 'a0468f1cd0ac56c2', SDK+'/dist/core/model-runtime.js': 'e1fda34a4e82e106',
        SDK+'/dist/core/session-manager.js': 'df73493eb63a0309', SDK+'/dist/core/tools/read.js': '0fa71ef3202dbb88',
        SDK+'/dist/core/tools/write.js': '0e9daec15a5001ca',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js': '528d9347477e0362',
        'node_modules/openai/client.mjs': '7cffd2a437dc1eda',
    }
    for name in ('k4-host.mjs', 'k4-capture.mjs', 'k4_witness.py', 'k4_replay.py', 'audit_k4.py'):
        paths['experiments/v1.10/'+name] = ''
    locks = {path: digest(ROOT / path) for path in paths}
    for path, prefix in paths.items():
        check(locks[path].startswith(prefix), path)
    return locks


def same(left, right):
    # Do not accept True for 1 or null for a missing field.
    return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)


def contract(i, case, ref, evidence=None):
    """Authorize the finite retained projection. Public reconstruction only checks the published footprint."""
    n, g = ref['n'], ref['g']
    writes = case['writes']
    parent = {name: BASE.get(name) for name in writes}
    start = ['spawn_agent', 'wait_agents', 'inspect_agent'] + ['read']*(len(parent)+bool(n)) + ['stop']
    later = ['wait_agents', 'inspect_agent'] + ['read']*bool(n) + ['stop']
    worker = ['write']*len(writes) + ['stop']
    index = None
    if n:
        index = dict(modifiedFiles=ref['tracked'], untrackedFiles=ref['labels'], task=False, session=False,
                     **fingerprint(n), cross=2 if i else 0,
                     checks=dict(deniedBeforeRead=20, deniedBeforeReturn=7, inspectDelta=20, waitDelta=20))
    receipt = dict(id=case['id'], start=start, worker=worker, later=later, index=index, listed=False, inspectable=False,
                   parent=parent, early=n or None, late=n or None, after=hashes(BASE))
    witness = dict(before=hashes(BASE | writes), tracked=ref['tracked'], added=ref['added'], g=g, stable=True)
    if evidence is None:
        return receipt, witness
    prefix = evidence['rootBytes']
    check(type(prefix) is int and 0 < prefix < 4096, 'temporary prefix size')
    address = prefix + len(f'/case-{i}/project/{ADDR}') if n else 0
    expected = dict(receipt=receipt, witness=witness, native=n, revision=ref['revision'], claims=len(worker),
                    traceRows=2*(len(start)+len(later)), rootBytes=prefix, addressBytes=address)
    check(same(evidence, expected), 'unexpected retained fixture evidence')
    return evidence['receipt'], evidence['witness']


def measure(i, evidence=None, record=None):
    case = CASES[i]
    ref, patches, results = replay(case, evidence)
    receipt, witness = contract(i, case, ref, evidence)
    if record is not None:
        check(same(record, dict(evidence=evidence, results=results)), 'changed replay or unapproved fields')
    labels = []
    delta = 0
    cross = denied = late = 0
    if (index := receipt['index']) is not None:
        labels = index['modifiedFiles'] + index['untrackedFiles']
        delta = index['checks']['waitDelta']
        cross = index['cross']
        denied = index['checks']['deniedBeforeRead']
        late = index['checks']['deniedBeforeReturn']
    changed = witness['tracked'] + witness['added']
    parent = ['absent' if receipt['parent'][name] is None else 'same' if receipt['parent'][name] == value else 'old'
              for name, value in case['writes'].items()]
    arms = {arm: dict(bytes=len(patches[arm].encode()), **{k: v for k, v in r.items() if k != 'files'})
            for arm, r in results.items()}
    row = dict(id=case['id'], frames=[len(receipt[k]) for k in ('start', 'worker', 'later')],
               parent=parent, listed=receipt['listed'], inspectable=receipt['inspectable'],
               changed=len(changed), labels=labels, literal=len(set(labels) & set(changed)),
               suffix=sum(k.endswith('.patch') for k in labels)+bool(index), absolute=int(bool(index)),
               registration=int(bool(index)), delta=delta, rejected=[denied, late, cross],
               nativeHash=index['hash'] if index else None, readEqual=receipt['late'] == receipt['early'] == ref['n']
               if index else None, arms=arms)
    return row, patches, results


def summarize(rows):
    selected = [r for r in rows if r['changed']]
    idle = [r for r in rows if not r['changed']]
    check(len(selected) == 16 and len(idle) == 1 and not idle[0]['arms'] and not idle[0]['delta'] and
          idle[0]['parent'] == ['same'] and idle[0]['registration'] == 0, 'idle control')
    totals = {}
    for arm in ARMS:
        points = [r['arms'][arm] for r in selected]
        totals[arm] = dict(bytes=sum(p['bytes'] for p in points), checks=sum(p['check'] == 0 for p in points),
                           applies=sum(p['apply'] == 0 for p in points),
                           presentAfterApply=sum(p['apply'] == 0 and p['present'] for p in points),
                           business=sum(p['business'] for p in points), exact=sum(p['exact'] for p in points),
                           acceptedIncomplete=[r['id'] for r in selected if r['arms'][arm]['apply'] == 0
                                               and not r['arms'][arm]['exact']])
    counts = [sum(r['frames'][j] for r in rows) for j in range(3)]
    denied = [sum(r['rejected'][j] for r in rows) for j in range(3)]
    return dict(frames=counts, transports=sum(counts), toolResults=sum(counts)-3*len(rows),
                rootSessions=2*len(rows), isolatedSessions=len(rows), changes=sum(r['changed'] for r in rows),
                parent={s: sum(r['parent'].count(s) for r in rows) for s in ('old', 'absent', 'same')},
                labels=sum(len(r['labels']) for r in rows), literal=sum(r['literal'] for r in rows),
                uniqueSuffix=sum(r['suffix'] == 1 for r in selected), uniqueAbsolute=sum(r['absolute'] == 1 for r in selected),
                registered=sum(r['registration'] for r in rows), relativeAddressBytes=len(ADDR)*len(selected),
                equalReads=sum(r['readEqual'] for r in selected), listed=sum(r['listed'] for r in rows),
                inspectable=sum(r['inspectable'] for r in rows), deltaPerReplyType=sum(r['delta'] for r in rows),
                denied=denied, totals=totals,
                native='STOP_AS_LOSSLESS_HANDOFF' if totals['N']['exact'] < len(selected) else 'FIXTURE_ONLY',
                git='CHECK_HOST_COMPATIBILITY' if totals['G']['exact'] == len(selected) and
                denied == [320, 112, 30] else 'HOLD')


def analyze(folder=None, tmp=None):
    rows, copies = [], []
    report = StringIO()
    writer = csv.writer(report, lineterminator='\n')
    writer.writerow(['id', 'arm', 'addressBytes', 'bytes', 'sha256', 'check', 'apply', 'present', 'business',
                     'exact', 'missing', 'different'])
    for i, case in enumerate(CASES):
        record = evidence = None
        if tmp is not None:
            evidence = inspect(tmp / f'case-{i}', case)
            evidence['rootBytes'] = len(str(tmp).encode())
        elif folder is not None:
            record = json.loads(gzip.decompress(safe_file(folder / f'{i}.json.gz').read_bytes()))
            evidence = record['evidence']
        row, patches, results = measure(i, evidence, record)
        if tmp is not None:
            data = json.dumps(dict(evidence=evidence, results=results), sort_keys=True).encode()
            with (folder / f'{i}.json.gz').open('xb') as f:
                f.write(gzip.compress(data, mtime=0))
        rows.append(row)
        copies.append(patches.get('N'))
        if evidence is not None:
            for arm, p in patches.items():
                r = results[arm]
                writer.writerow([case['id'], arm, evidence['addressBytes'], len(p.encode()),
                                 fingerprint(p)['hash'], r['check'], r['apply'], r['present'], r['business'],
                                 r['exact'], '|'.join(r['missing']), '|'.join(r['differing'])])
    # Compare the synthetic bytes themselves, not identities inferred from hashes.
    equal = [[CASES[i]['id'], CASES[j]['id']] for i, n in enumerate(copies) for j in range(i+1, len(rows))
             if n and n == copies[j] and CASES[i]['writes'] != CASES[j]['writes']]
    return dict(rows=rows, equalNative=equal, summary=summarize(rows)), report.getvalue().encode()


def collect(tmp, private):
    return analyze(private, tmp)


def verify(folder):
    data = json.loads(PUBLIC.read_bytes())
    if folder:
        folder = Path(os.path.abspath(folder))
        check(not folder.is_symlink() and folder.is_dir() and folder.stat().st_mode & 0o777 == 0o700, 'archive')
        names = [f'{i}.json.gz' for i in range(len(CASES))] + ['result.json', 'audit.csv']
        check(sorted(p.name for p in folder.iterdir()) == sorted(names + ['SHA256SUMS']), 'archive members')
        for name in names + ['SHA256SUMS']:
            check(safe_file(folder / name).stat().st_mode & 0o777 == 0o600, 'private permissions')
        check(sorted((folder / 'SHA256SUMS').read_text().splitlines()) ==
              sorted(f'{digest(folder / name)}  {name}' for name in names), 'archive digest')
        check(PUBLIC.read_bytes() == (folder / 'result.json').read_bytes(), 'private result')
    rebuilt, ledger = analyze(folder)
    check(same(data, dict(reference=REFERENCE, hashes=bindings(), verified_files=True, natural_tasks=0,
                          production_change=False, model_requests=0, **rebuilt)), 'reconstructed table')
    if folder:
        check(ledger == (folder / 'audit.csv').read_bytes(), 'audit bytes')
    print('private evidence' if folder else 'public fixture replay', data['summary']['native'],
          data['summary']['git'], 'exact N/R/L/G:', *[data['summary']['totals'][k]['exact'] for k in ARMS])


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--retain', type=Path)
    modes.add_argument('--saved', type=Path)
    modes.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if args.saved or args.verify:
        verify(args.saved)
    else:
        sys.stdout.buffer.write(run('k4-host.mjs', REFERENCE, len(CASES), collect, bindings, args.retain))
