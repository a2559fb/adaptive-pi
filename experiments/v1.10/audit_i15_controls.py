"""ENV-I15 C: synthetic stop projections, never a replay against a real provider."""
import argparse
import csv
import gzip
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, check, digest, run
from audit_i15 import archive, REFERENCE
from i15_live_verify import bindings as previous, shape, verify as verify_recording

PUBLIC = ROOT/'experiments/data/v1.10/i15-controls.json'
DESIGN = '400 503 empty parse failed identity missing negative sum ok'.split()
KEYS = ('phase', 'http', 'terminal', 'same', 'counters')


def bindings():
    locks = previous()
    for name, h in {
        'docs/v1.10-env-i15-controls.md': '44d04d656a56e366dbebc79ba9b7799e0bf03247e6bec77d078786b99cdcdca3',
        'experiments/data/v1.10/i15-live.json': 'c3a34e5c8ca33b426808fe413012880aadb5a22b965d88fda8330c43b1796bb0',
    }.items():
        check(digest(ROOT/name) == h, name)
        locks[name] = h
    for f in ('audit_i15_controls.py', 'i15-stops.mjs'):
        locks['experiments/v1.10/'+f] = digest(HERE/f)
    return locks


def inspect(t, name):
    check(set(t) == {'name', 'attempts', 'events', 'shape', 'sdk', *KEYS} and t['name'] == name and
          t['attempts'] == 1 and t['shape'] == shape(0, 'E'), 'protocol')
    no_event = name in ('400', '503', 'empty', 'parse')
    term = 'none' if no_event else 'failed' if name == 'failed' else 'completed'
    http = int(name) if name.isdigit() else 200
    same = None if no_event else name != 'identity'
    counts = 'none' if no_event else {'missing': 'missing', 'negative': 'invalid', 'sum': 'inconsistent'}.get(name, 'valid')
    check((http, term, same, counts) == tuple(t[k] for k in KEYS[1:]), 'finite categories')
    check(t['events'] == ([] if no_event else ['response.output_item.done', 'response.'+term]), 'decoded events')
    check(t['sdk'] == ('stop' if name in ('sum', 'ok') else 'error'), 'SDK state')
    check(t['phase'] == {'sum': 'settle', 'ok': 'complete'}.get(name, 'response'), 'guard projection')
    return {k: t[k] for k in ('name', 'sdk', *KEYS)}


def project(rows):
    check([r['name'] for r in rows] == DESIGN, 'order')
    partitions = {}
    for arm, n in zip('GHTV', [1, 2, 3, 5], strict=True):
        groups = {}
        for r in rows:
            key = tuple(r[k] for k in KEYS[:n])
            groups.setdefault(key, []).append(r['name'])
        partitions[arm] = dict(groups=len(groups), pairs=sum(len(g)*(len(g)-1)//2 for g in groups.values()),
                              collisions=[g for g in groups.values() if len(g) > 1])
    return partitions


def rebuild(folder):
    rows = [inspect(json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes())), name)
            for i, name in enumerate(DESIGN)]
    buf = StringIO()
    writer = csv.DictWriter(buf, fieldnames=rows[0].keys(), lineterminator='\n')
    writer.writeheader()
    writer.writerows(rows)
    return dict(study='ENV-I15-stops', rows=rows, partitions=project(rows),
                compatible=[r['name'] for r in rows if r['phase'] == 'response']), buf.getvalue().encode()


def collect(tmp, folder):
    for i in range(len(DESIGN)):
        with (folder/f'{i}.json.gz').open('xb') as f:
            f.write((tmp/'checks'/f'{i}.json.gz').read_bytes())
    return rebuild(folder)


def verify(folder):
    verify_recording(None)
    d = json.loads(PUBLIC.read_bytes())
    check(d['hashes'] == bindings() and d['reference'] == REFERENCE and not d['model_requests'] and
          d['partitions'] == project(d['rows']) and d['compatible'] == DESIGN[:8], 'public bindings')
    if folder:
        archive(folder, {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(len(DESIGN))}, PUBLIC)
        result, ledger = rebuild(folder)
        check(all(d[k] == v for k, v in result.items()) and ledger == (folder/'audit.csv').read_bytes(), 'rebuild')
    print('saved' if folder else 'public', {k: (v['groups'], v['pairs']) for k, v in d['partitions'].items()})


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--retain', type=Path)
    mode.add_argument('--saved', type=Path)
    mode.add_argument('--verify', action='store_true')
    opt = parser.parse_args()
    if opt.saved or opt.verify:
        verify(opt.saved)
    else:
        sys.stdout.buffer.write(run('i15-stops.mjs', REFERENCE, len(DESIGN), collect, bindings, opt.retain))
