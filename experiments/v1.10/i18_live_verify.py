"""Read-only reconstruction for the closed I18 batch. Never invokes a provider."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i18_ledger import Ledger, summarize, charges
from i18_oracle import CASES, HERE, MODEL, ROOT, SCHEDULE, check, compact, digest, item, shape, validate

REFERENCE = 'd47fe7d54a6ccb7eafe6f61404ab246d2d54ff33'
PUBLIC = ROOT/'experiments/data/v1.10/i18-live.json'
PREFLIGHT = ROOT/'experiments/data/v1.10/i18-preflight.json'
RUNNER = 'ee06035c0eb9425563b9e231222ba1700f88265cf39b3cd7235434fe3f568fdc'
LOCKS = '83b3d3c2d8971a457ec21843374210cc64139a6dd90f93ab5b3afcb2798d9f5b'
SOURCES_SHA = {'dry.jsonl': 'f66979eeaa99cafbf5f5384fae76f496ee824449056d28462d6ecfe6f6f2c643',
               'tasks.jsonl': 'ad00fb8edefc586f81fd869b2b3a582d2912d1e6b9832cbc1d36c1be84307185',
               'disk.json': '513d50cf365eeb816bdfbacf77a42629d36d743d1a4aab5e3e02415f50d1b415'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
ANCHOR = dict(runner=RUNNER, rates=RATES, locks=LOCKS)


def bindings():
    check(digest(PREFLIGHT) == 'b86ceb7c70d32ecc3a3dc7b8c08ce74424bac12185525717354ea1a9cc074676', 'preflight')
    hashes = json.loads(PREFLIGHT.read_bytes())['hashes']
    for name, value in hashes.items():
        check(digest(ROOT/name) == value, name)
    paths = ['docs/v1.10-env-i18-plan.md']
    paths.extend('experiments/v1.10/'+s for s in ('i18-cases.json', 'i18-work.mjs', 'i18-run.mjs', 'i18-sim.mjs',
                 'i16-project.mjs', 'i16-cases.json', 'i16-flight.mjs', 'i16-sim.mjs'))
    paths.extend('node_modules/@earendil-works/'+s for s in ('pi-ai/dist/api/openai-responses.js',
                 'pi-ai/dist/api/openai-responses-shared.js', 'pi-coding-agent/dist/core/model-runtime.js',
                 'pi-coding-agent/dist/core/tools/write.js', 'pi-coding-agent/dist/core/tools/read.js'))
    paths.append('node_modules/openai/client.mjs')
    check(sha256(compact({p: hashes[p] for p in paths}).encode()).hexdigest() == LOCKS, 'runner bindings')
    for path in [PREFLIGHT, HERE/'i18_live_verify.py']:
        hashes[str(path.relative_to(ROOT))] = digest(path)
    return hashes


def dry_bytes():
    rows = [dict(mode='dry', anchor=ANCHOR), *[dict(name=k, shapes=v) for k, v in validate().items()], dict(passed=True)]
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == SOURCES_SHA['dry.jsonl'], '192 preflight encodings')
    return raw


def compare(scores, indices):
    out = {}
    for arm in ('N', 'R'):
        total = Counter()
        for p in indices:
            total.update(scores[p, arm]['cost'])
        out[arm] = dict(total)
    return out


def summarize_batch(rows, elapsed):
    check([tuple(r['cell']) for r in rows] == SCHEDULE, 'eight pairs in order')
    scores, route, first = {}, [], {}
    physical = Counter()
    for row in rows:
        p, arm = row['cell']
        check(row['outcome'] == 'written' and not row['frames'][-1]['batch'], 'observed submissions')
        score = summarize(row)
        for frame in row['frames']:
            check(physical['usdE7']+133120 <= 1800000 and physical['requests'] < 64, 'reservation')
            check(frame['usage'][3] is None and frame['usage'][5] is not None, 'counter availability')
            physical.update(charges(frame['usage']))
            physical.update(dict(requests=1, reasoning=frame['usage'][5]))
        score['cost']['reasoning'] = sum(fr['usage'][5] for fr in row['frames'])
        scores[p, arm] = score
        initial = row['frames'][0]
        first[p, arm] = (shape(p, arm, []), initial['usage'][0])
        route.append(score['route'])
    check(all(first[p,'N'] == first[p,'R'] for p in range(8)), 'same initial payload and input count')
    all_pairs = compare(scores, range(8))
    n, r = all_pairs['N'], all_pairs['R']
    check(all(n[k]+r[k] == v for k,v in physical.items()), 'total usage')
    check(type(elapsed) is int and n['ms']+r['ms'] <= elapsed <= 600000, 'elapsed')
    wins, losses, fewer, more, omit = [], [], [], [], []
    for p in range(8):
        left, right = [scores[p,a]['cost'] for a in 'NR']
        if left['passed'] != right['passed']:
            (wins if right['passed'] else losses).append(p)
        if left['passed'] and right['passed'] and left['previews'] != right['previews']:
            (fewer if right['previews'] < left['previews'] else more).append(p)
        pair = compare(scores, [j for j in range(8) if j != p])
        omit.append({k:[pair['N'][k],pair['R'][k]] for k in ['passed','nonCached','ms','usdE7']})
    groups = {label: compare(scores, indices) for label,indices in [
        ('currentExamples', range(6)), ('history', [0,3,4]), ('outputs', [1,2,5]), ('controls', [6,7]),
        ('neutralFirst', [0,2,4,6]), ('recordFirst', [1,3,5,7])]}
    # Standardized all-source probe, not an extra model call or an observed read.
    encoding = [[item(p, 'R', 'FHO')[1]-item(p, 'N', 'FHO')[1],
                 shape(p, 'R', [['FHO']])['bytes']-shape(p, 'N', [['FHO']])['bytes']] for p in range(8)]
    time_ok = 10*r['ms'] <= 11*n['ms']
    quality = len(wins) >= 2 and 100*r['nonCached'] <= 105*n['nonCached']
    economy = r['passed'] >= n['passed'] and 10*r['nonCached'] <= 9*n['nonCached'] and all(
        k['nonCached'][1] <= k['nonCached'][0] for k in omit)
    advance = not losses and r['rework'] <= n['rework'] and time_ok and (quality or economy)
    return dict(arms=all_pairs, groups=groups, routes=route, wins=wins, losses=losses,
                fewerPreviews=fewer, morePreviews=more, allSourceByteDelta=encoding, omit=omit,
                timeWithinLimit=time_ok, quality=quality, economy=economy,
                decision='REPLICATE_ON_NEW_PROJECTS' if advance else 'KEEP_INDEPENDENT_VERIFICATION')


def packet(rows, elapsed):
    dry_bytes()
    return dict(study='ENV-I18', reference=REFERENCE, hashes=bindings(), resource='Proxy/'+MODEL, effort='low',
                ratesPerMillion=RATES, natural_tasks=0, production_change=False, astra_requests=0,
                provider_bill_verified=False, projects=len(CASES), elapsedMs=elapsed, rows=rows,
                comparison=summarize_batch(rows, elapsed))


def inspect(events, proof):
    ledger = Ledger(events)
    ledger.inspect()
    check(proof == dict(journal=SOURCES_SHA['tasks.jsonl'], directories=len(ledger.rows), files=ledger.files), 'disk')
    check(all(ledger.shapes[j] == ledger.shapes[j+len(ledger.rows[i]['frames'])]
              for i,j in starts(ledger.rows)), 'paired wire')
    return packet(ledger.rows, ledger.clock)


def starts(rows):
    idx = 0
    for i in range(0,len(rows),2):
        yield i, idx
        idx += len(rows[i]['frames'])+len(rows[i+1]['frames'])


def rebuild(folder):
    runner = folder.parent/'i18-live.mjs'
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
            writer.writerow([ordinal, *row['cell'], j, f['bytes'], f['ms'], *f['usage'], charges(f['usage'])['usdE7'],
                             ','.join(f['batch']), row['outcome'] if j+1 == len(row['frames']) else 'query'])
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
          result['arms']['N']['passed'], '->', result['arms']['R']['passed'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
