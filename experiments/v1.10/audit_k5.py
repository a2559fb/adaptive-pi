"""ENV-K5: run a temporary offline host, or verify a previously saved finite projection."""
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
from k4_witness import safe_file
from k5_replay import SCHEDULE, same
from k5_score import TOOLS, project, summarize
from k5_witness import inspect

REFERENCE = '3ab93aa2578e38edc2073b6d76c7f121c04e9444'
PUBLIC = ROOT / 'experiments/data/v1.10/k5.json'
SIZE = len(SCHEDULE)


def bindings():
    prior = ROOT / 'experiments/data/v1.10/k4.json'
    check(digest(prior) == 'c31aacad979f2b1329a4e4a6ac82f247892178240097bd2b118c16b1fe079089', 'K4 projection')
    paths = json.loads(prior.read_bytes())['hashes'] | {
        'experiments/data/v1.10/k4.json': digest(prior),
        'docs/v1.10-env-k5-plan.md': 'c786da96f91791c27bab3ff426a03158bd7c6c8a842114fda6943a8bb66be70a',
        'experiments/v1.10/k5-cases.json': '58b5ae2f99256d290e32c055dbb2430399b1732a9b41d591d19851686e655778',
        SDK+'/dist/core/tools/edit.js': '6e7fa99a8ac15e8a42d56158f52bd49c68a977a530a143f162858f755af572c5',
        SDK+'/dist/core/tools/truncate.js': '544b9c46a87e0bc2751919ce6ef37a47038cdbee5655b3723e7c24fe7a4db5ae',
    }
    for name in ('k5-host.mjs', 'k5-script.mjs', 'k5-capture.mjs', 'k5_witness.py', 'k5_replay.py',
                 'k5_score.py', 'audit_k5.py'):
        paths['experiments/v1.10/'+name] = digest(HERE / name)
    for path, expected in paths.items():
        check(digest(ROOT / path) == expected, path)
    return paths


def evaluate(i, evidence, micros, record=None):
    check(set(micros) == {k for k in ('prior', 'main') if k in evidence['data']} and
          all(type(v) is int and v >= 0 for v in micros.values()), 'local timings')
    row, results = project(i, evidence)
    bound = dict(evidence=evidence, micros=micros, results=results)
    if record is not None:
        check(same(record, bound), 'replayed files')
    return row, bound


def analyze(folder, tmp=None):
    rows = []
    report = StringIO()
    writer = csv.writer(report, lineterminator='\n')
    writer.writerow(['i', 'id', 'layout', 'arm', 'status', 'captures', 'reject', 'git', 'micros', 'priorMicros',
                     'patchBytes', 'sha256', 'pages', 'pageBytes', 'firstWire', 'allWire', 'frames', 'toolCalls',
                     'claims', 'unknown', 'usageIncomplete', 'meteredLabels', 'diskCheck', 'diskApply', 'diskExact',
                     'readExact', 'forms'])
    for i in range(SIZE):
        path = folder / f'{i}.json.gz'
        if tmp is not None:
            evidence = inspect(tmp, i)
            data = evidence['data']
            micros = {k: data[k]['stats'].pop('micros') for k in ('prior', 'main') if k in data}
            row, bound = evaluate(i, evidence, micros)
            with path.open('xb') as f:
                f.write(gzip.compress(json.dumps(bound, sort_keys=True).encode(), mtime=0))
        else:
            bound = json.loads(gzip.decompress(safe_file(path).read_bytes()))
            micros = bound['micros']
            row, _ = evaluate(i, bound['evidence'], micros, bound)
        rows.append(row)
        p = row['patch'] or {}
        disk = row['results'].get('disk', {})
        writer.writerow([i, row['id'], row['layout'], row['arm'], row['status'], row['captures'], row['rejected'],
                         row['git'], micros.get('main'), micros.get('prior'), p.get('bytes'), p.get('hash'),
                         len(row['pages']), sum(row['pages']), row['firstWire'], row['allWire'], sum(row['frames']),
                         row['toolCalls'], row['claims'], row['unknown'], row['incomplete'], row['total'],
                         disk.get('check'), disk.get('apply'), disk.get('exact'), row['results'].get('read', {}).get('exact'),
                         '|'.join(row['forms'])])
    return dict(declarations=TOOLS, rows=rows, summary=summarize(rows)), report.getvalue().encode()


def collect(tmp, private):
    return analyze(private, tmp)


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
        # The form is an observation at a receiver, not a Git property: do not infer it from patch bytes.
        rows = [project(i, forms=row['forms'])[0] for i, row in enumerate(data['rows'])]
        rebuilt = dict(declarations=TOOLS, rows=rows, summary=summarize(rows))
    check(same(data, dict(reference=REFERENCE, hashes=bindings(), verified_files=True, natural_tasks=0,
                          production_change=False, model_requests=0, **rebuilt)), 'reconstructed table')
    result = rebuilt['summary']
    print('private evidence' if folder else 'public fixture replay', result['decision'],
          result['transports'], 'memory attempts; exact N/G:', *[result['paired'][a]['disk'] for a in 'NG'])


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
        sys.stdout.buffer.write(run('k5-host.mjs', REFERENCE, SIZE, collect, bindings, args.retain))
