"""Read-only reconstruction for the closed K2 batch. Never invokes a provider."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k2_ledger import Ledger, charges
from k2_score import summarize
from k2_oracle import CASES, HERE, MODEL, ROOT, check, compact, digest, validate

REFERENCE = '7e002d90215ad83b002bfaccedfab192af27ec17'
PUBLIC = ROOT/'experiments/data/v1.10/k2-live.json'
PREFLIGHT = ROOT/'experiments/data/v1.10/k2-preflight.json'
RUNNER = 'f948dfdbffb0aa600e58ee6b5765933c56a2b50e858fb4be0d937830ad641bb7'
LOCKS = '19ef65ff85a54dfa805845b23eafdec921290d79965ad3537d1eff4e8609728a'
SOURCES_SHA = {'dry.jsonl': 'a8a2c482fa571cfa7fd38b7cff3ac8c10c6451888d0a6f87611ad46686db9d1f',
               'tasks.jsonl': 'd509b01179d27b34cbacb702875fb4b1489b1c7720ba85cfe42725a56dd0b87f',
               'disk.json': '41b45b72fd32cf8a48fb10149388c06fefb0e0086d5b55a204dc5d33ebb78729'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
ANCHOR = dict(runner=RUNNER, rates=RATES, locks=LOCKS)


def bindings():
    check(digest(PREFLIGHT) == 'f55e469c2c42ecbf68db27d91a3c43d829c907239182f16647e5e6dac9475391', 'preflight')
    hashes = json.loads(PREFLIGHT.read_bytes())['hashes']
    for name, value in hashes.items():
        check(digest(ROOT/name) == value, name)
    paths = ['docs/v1.10-env-k2-plan.md']
    paths.extend('experiments/v1.10/'+s for s in ('k2-cases.json', 'k2-work.mjs', 'k2-run.mjs', 'k2-sim.mjs',
                 'i16-project.mjs', 'i16-cases.json', 'i16-flight.mjs', 'i16-sim.mjs'))
    paths.extend('node_modules/@earendil-works/'+s for s in ('pi-ai/dist/api/openai-responses.js',
                 'pi-ai/dist/api/openai-responses-shared.js', 'pi-coding-agent/dist/core/model-runtime.js',
                 'pi-coding-agent/dist/core/tools/write.js', 'pi-coding-agent/dist/core/tools/read.js'))
    paths.append('node_modules/openai/client.mjs')
    check(sha256(compact({p: hashes[p] for p in paths}).encode()).hexdigest() == LOCKS, 'runner bindings')
    for path in [PREFLIGHT, HERE/'k2_live_verify.py']:
        hashes[str(path.relative_to(ROOT))] = digest(path)
    return hashes


def dry_bytes():
    rows = [dict(mode='dry', anchor=ANCHOR), *[dict(name=k, shapes=v) for k, v in validate().items()], dict(passed=True)]
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == SOURCES_SHA['dry.jsonl'], '336 preflight encodings')
    return raw


def packet(rows, elapsed):
    dry_bytes()
    return dict(study='ENV-K2', reference=REFERENCE, hashes=bindings(), resource='Proxy/'+MODEL, effort='low',
                ratesPerMillion=RATES, natural_tasks=0, production_change=False, astra_requests=0,
                provider_bill_verified=False, projects=len(CASES), elapsedMs=elapsed, rows=rows,
                comparison=summarize(rows,elapsed))


def inspect(events, proof):
    check(set(proof)=={'journal','witness'} and proof['journal']==SOURCES_SHA['tasks.jsonl'], 'journal')
    ledger = Ledger(events)
    rows = ledger.inspect(proof['witness'])
    result = packet(rows,ledger.clock)
    for k,v in [('jobs',ledger.jobs),('requests',len(ledger.shapes)),('usdE7',ledger.spent)]:
        check(sum(c[k] for c in result['comparison']['columns'].values())==v,'physical '+k)
    return result


def rebuild(folder):
    runner = folder.parent/'k2-live.mjs'
    check(not folder.is_symlink() and not runner.is_symlink() and digest(runner) == RUNNER, 'runner')
    for name, value in SOURCES_SHA.items():
        check(not (folder/name).is_symlink() and digest(folder/name) == value, 'evidence binding')
    check((folder/'dry.jsonl').read_bytes() == dry_bytes(), 'dry run')
    header, *events = map(json.loads, (folder/'tasks.jsonl').read_bytes().splitlines())
    check(header == dict(mode='tasks', anchor=ANCHOR), 'anchor')
    return inspect(events, json.loads((folder/'disk.json').read_bytes()))


def audit_csv(data):
    buf = StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    writer.writerow('ordinal p arm step bytes ms input output cacheRead cacheWrite total reasoning usdE7 batch outcome'.split())
    ordinal = 0
    for row in data['rows']:
        for j, f in enumerate(row['frames']):
            writer.writerow([ordinal, row['p'], row['arm'], j, f['bytes'], f['ms'], *f['usage'], charges(f['usage'])['usdE7'],
                             ''.join(f['batch']), row['outcome'] if j+1 == len(row['frames']) else 'query'])
            ordinal += 1
    return buf.getvalue().encode()


def verify(folder=None):
    raw = PUBLIC.read_bytes()
    d = json.loads(raw)
    check(compact(packet(d['rows'], d['elapsedMs'])) == compact(d), 'public arithmetic')
    if folder:
        names = set(SOURCES_SHA) | {'result.json', 'audit.csv'}
        check(not folder.is_symlink() and {p.name for p in folder.iterdir()} == names | {'SHA256SUMS'} and
              all(not p.is_symlink() and p.is_file() for p in folder.iterdir()), 'archive files')
        for line in (folder/'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in names and digest(folder/name) == h, 'checksum')
            names.remove(name)
        check(not names and (folder/'result.json').read_bytes() == raw and (folder/'audit.csv').read_bytes() == audit_csv(d)
              and compact(rebuild(folder)) == compact(d), 'archive reconstruction')
    result = d['comparison']
    print('saved' if folder else 'public arithmetic', result['decision'], len(d['rows']), 'starts, passes:',
          result['columns']['B']['passed'], '->', result['columns']['M']['passed'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
