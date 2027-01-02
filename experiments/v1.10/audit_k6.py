"""ENV-K6: run a temporary offline host, or verify a previously saved finite projection."""
import argparse
import csv
import gzip
from io import StringIO
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, check, digest, run
from k4_witness import safe_file
from k5_score import TOOLS
from k6_replay import (CFG, PROJECTS, SCALES, fingerprint, reference, same, scale, scale_observed)
from k6_score import controls, score, summary
from k6_witness import inspect, load, scale_files

REFERENCE = 'd2602d3427788aaecee0f7fa87ebcbc869efb6eb'
PUBLIC = ROOT / 'experiments/data/v1.10/k6.json'
SIZE = len(PROJECTS) + len(SCALES)


def bindings():
    prior = ROOT / 'experiments/data/v1.10/k5.json'
    check(digest(prior) == '939b898a194e18ab2294b54871ee6901238433a8c5b5bac896e5d3f10c6a6398', 'K5 projection')
    table = json.loads(prior.read_bytes())['hashes'] | {
        'experiments/data/v1.10/k5.json': digest(prior),
        'docs/v1.10-env-k6-plan.md': '6a3508222bf5ccb8aae8e8662d0873efba8a704402ddc0c3aa14f56931f9caba',
        'experiments/v1.10/k6-cases.json': 'e8b2b89288e4362158f2fbdb725f35c86ef5e3c25bb83259dfae15e5e4f4874f',
    }
    for name in ('k6-driver.mjs', 'k6-host.mjs', 'k6-fixture.mjs', 'k6-script.mjs', 'k6-bound.mjs',
                 'k6-controls.mjs', 'k6-batch.mjs', 'k6_witness.py', 'k6_replay.py', 'k6_score.py', 'audit_k6.py'):
        table['experiments/v1.10/'+name] = digest(HERE / name)
    for path, expected in table.items():
        check(digest(ROOT / path) == expected, path)
    return table


def packet(rows, scales, checks):
    return dict(declarations=TOOLS, sources=[fingerprint(reference('work', j)['patch']) for j in range(3)],
                rows=rows, scales=scales, controls=controls(checks), summary=summary(rows, scales))


def evaluate(i, evidence, saved=None):
    if i < len(PROJECTS):
        row, outcomes = score(i, evidence)
    else:
        row, outcomes = scale(SCALES[i-len(PROJECTS)], evidence)
    record = dict(evidence=evidence, outcomes=outcomes)
    if saved is not None:
        check(same(record, saved), 'paired application outcomes')
    return row, record


def analyze(folder, tmp=None):
    rows, scales = [], []
    checks = controls(load(tmp / 'controls.json')) if tmp else None
    report = StringIO()
    writer = csv.writer(report, lineterminator='\n')
    writer.writerow(['i', 'layout', 'indexed', 'arm', 'phase', 'case', 'forms', 'complete', 'reads',
                     'linesWithPrefix', 'linesWithoutPrefix', 'readWire', 'loads', 'checks', 'ticketBytes',
                     'controlDelta', 'additions', 'gitG', 'gitT', 'scratchFiles', 'scratchBytes', 'patchBytes'])
    for i in range(SIZE):
        path = folder / f'{i}.json.gz'
        if tmp is not None:
            evidence = inspect(tmp, i) if i < len(PROJECTS) else scale_files(tmp, SCALES[i-len(PROJECTS)])
            row, record = evaluate(i, evidence)
            if i == 0:
                record['controls'] = checks
            with path.open('xb') as out:
                out.write(gzip.compress(json.dumps(record, sort_keys=True).encode(), mtime=0))
        else:
            record = json.loads(gzip.decompress(safe_file(path).read_bytes()))
            if i == 0:
                checks = controls(record.pop('controls'))
            evidence = record['evidence']
            row, _ = evaluate(i, evidence, record)
        if i < len(PROJECTS):
            rows.append(row)
            for s, stage in enumerate(row['stages']):
                for j, case in enumerate(CFG['probes']):
                    p = evidence['phases'][s]['probes'][j]
                    sizes = [sum(item[k] for item in evidence['sizes']) if not s and not j else None for k in (0, 1)]
                    writer.writerow([i, row['layout'], row['indexed'], row['arm'], CFG['phases'][s], case['name'],
                                     stage['forms'][j], stage['delivered'][j] if j < 4 else None,
                                     stage['readCounts'][j], p['line']*len(p['protocol']['frames']),
                                     *[stage[k][j] for k in ('lines', 'wire', 'loads', 'proof')], *sizes, *[None]*6])
        else:
            scales.append(row)
            writer.writerow([i, *[None]*15, row['n'], *row['git'], *row['scratch'], row['patch']['bytes']])
    return packet(rows, scales, checks), report.getvalue().encode()


def collect(tmp, private):
    return analyze(private, tmp)


def rebuild(data):
    rows = [score(i, forms=[stage['forms'] for stage in r['stages']])[0] for i, r in enumerate(data['rows'])]
    scales = [scale(n, scale_observed(r))[0] for n, r in zip(SCALES, data['scales'], strict=True)]
    return packet(rows, scales, data['controls'])


def verify(folder):
    data = json.loads(PUBLIC.read_bytes())
    if folder:
        folder = Path(os.path.abspath(folder))
        check(not folder.is_symlink() and folder.is_dir() and folder.stat().st_mode & 0o777 == 0o700, 'archive')
        names = [f'{i}.json.gz' for i in range(SIZE)] + ['result.json', 'audit.csv']
        check(sorted(p.name for p in folder.iterdir()) == sorted(names + ['SHA256SUMS']), 'archive members')
        for name in names + ['SHA256SUMS']:
            check(safe_file(folder / name).stat().st_mode & 0o777 == 0o600, 'private permissions')
        check(sorted((folder / 'SHA256SUMS').read_text().splitlines()) ==
              sorted(f'{digest(folder / name)}  {name}' for name in names), 'archive digest')
        check(PUBLIC.read_bytes() == (folder / 'result.json').read_bytes(), 'private result')
        rebuilt, ledger = analyze(folder)
        check(ledger == (folder / 'audit.csv').read_bytes(), 'audit bytes')
    else:
        # Observations of receiver forms, index controls and scratch sizes are not inferred from Git.
        rebuilt = rebuild(data)
    check(same(data, dict(reference=REFERENCE, hashes=bindings(), verified_files=True, natural_tasks=0,
                          production_change=False, model_requests=0, **rebuilt)), 'reconstructed table')
    result = rebuilt['summary']
    print('private evidence' if folder else 'public fixture replay', result['bound'], result['batch'],
          result['transports'], 'memory attempts; restart N/S/B:',
          *[result['stages']['restart'][a]['delivered'] for a in 'NSB'])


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
        sys.stdout.buffer.write(run('k6-driver.mjs', REFERENCE, SIZE, collect, bindings, args.retain))
