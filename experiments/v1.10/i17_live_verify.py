"""Read-only audit of the closed I17 sample. No provider dependency or execution mode.

The frozen Ledger validates the original event sequence. This module independently
reconstructs costs from the published projection, including remounts and path sharing.
"""
import argparse
from collections import Counter
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i17_ledger import Ledger, grade
from i17_oracle import CASES, HERE, MODEL, ROOT, SOURCES, check, compact, digest, execute, mount, parse, shape, validate

REFERENCE = 'ac93ecdeb938b51967690c4516b6e60e6d423cb5'
PUBLIC = ROOT/'experiments/data/v1.10/i17-live.json'
PREFLIGHT = ROOT/'experiments/data/v1.10/i17-preflight.json'
RUNNER = '070bd00e26f3f2b2d9a33fcff6ea00cf6c4922aa4b672843398204f3db4cff98'
LOCKS = 'a7dd634b1e17c45216b6f26596e6d89ea6eab36ecf2cd1a797540b5b072144a9'
SOURCES_SHA = {'dry.jsonl': '005e46252cd6ec5822911d0f047a1f6294c42caf63e355c49e97b5bfb324a07c',
               'tasks.jsonl': '9d292e0856b9570d86619bb16c83a5e2d35b07757a0919ab96bda184fec1cdc4',
               'disk.json': 'b6edc4b1e2be341dafd51f482cbcc000a3075e67d970291aace2767ea47c4318'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
ANCHOR = dict(runner=RUNNER, rates=RATES, locks=LOCKS)


def bindings():
    check(digest(PREFLIGHT) == '02faab3b3641742cbb5eafac38a5eae26d7b6c31dbad8194536a4aab91780e89', 'preflight')
    hashes = json.loads(PREFLIGHT.read_bytes())['hashes']
    for name, value in hashes.items():
        check(digest(ROOT/name) == value, name)
    paths = ['docs/v1.10-env-i17-plan.md']
    paths.extend('experiments/v1.10/'+s for s in ('i17-cases.json', 'i17-work.mjs', 'i17-run.mjs', 'i17-sim.mjs',
                 'i16-project.mjs', 'i16-cases.json', 'i16-flight.mjs', 'i16-sim.mjs'))
    paths.extend('node_modules/@earendil-works/'+s for s in ('pi-ai/dist/api/openai-responses.js',
                 'pi-ai/dist/api/openai-responses-shared.js', 'pi-coding-agent/dist/core/model-runtime.js',
                 'pi-coding-agent/dist/core/tools/write.js', 'pi-coding-agent/dist/core/tools/read.js'))
    paths.append('node_modules/openai/client.mjs')
    check(sha256(compact({p: hashes[p] for p in paths}).encode()).hexdigest() == LOCKS, 'runner bindings')
    for path in [PREFLIGHT, HERE/'i17_live_verify.py']:
        hashes[str(path.relative_to(ROOT))] = digest(path)
    return hashes


def dry_bytes():
    rows = [dict(mode='dry', anchor=ANCHOR), *[dict(name=k, shapes=v) for k, v in validate().items()], dict(passed=True)]
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == SOURCES_SHA['dry.jsonl'], '96 preflight encodings')
    return raw


def charges(v):
    i, o, hit, write, total, reason = v
    # This particular sample omits writes and reports both read and reasoning subcounts.
    check(write is None and all(type(x) is int and x >= 0 for x in [i, o, hit, total, reason]) and
          hit <= i <= 4096 and reason <= o <= 512 and i+o == total > 0, 'observed usage')
    return dict(input=i, output=o, cacheRead=hit, total=total, reasoning=reason, nonCached=total-hit,
                usdE7=20*(i-hit)+2*hit+100*o)


def account(rows, elapsed):
    """Rebuild from de-identified frames. All six actually forked; every leaf attempted one write."""
    check(len(rows) == len(CASES) and type(elapsed) is int and 0 <= elapsed <= 600000, 'complete batch')
    physical, rebuilt = Counter(), []
    for p, parts in enumerate(rows):
        f = CASES[p]
        check(list(parts) == list('P'+f['branches']), 'branch order')
        prefix, project, sizes = [], {}, []
        for arm, part in parts.items():
            prior = prefix.copy()
            cost = Counter()
            check(type(part['ms']) is int and part['ms'] >= 0 and 0 < len(part['frames']) <= 4-len(prior), 'segment')
            check(part['ms']+(parts['P']['ms'] if arm != 'P' else 0) <= 120000, 'deadline')
            if prior:
                sizes.append(part['frames'][0]['bytes'])
                for old in prior[:-1]:
                    for units, length in mount(p, arm, old):
                        physical.update(dict(remounted=units, remountedBytes=length, objects=units, returnedBytes=length))
            for j, frame in enumerate(part['frames']):
                if prior:
                    for units, length in mount(p, arm, prior[-1]):
                        cost.update(dict(objects=units, returnedBytes=length))
                check(shape(p, arm, prior)['bytes'] == frame['bytes'] and type(frame['ms']) is int and
                      0 <= frame['ms'] <= 30001, 'frame')
                v = charges(frame['usage'])
                check(physical['usdE7']+cost['usdE7']+133120 <= 1800000, 'reserve')
                calls = frame['calls']
                check(type(calls) is list and len(calls) <= 3 and all(type(c) is str and 1 <= len(c) <= 3 and
                      set(c) <= SOURCES.keys() for c in calls), 'reads')
                cost.update(dict(requests=1, bodyBytes=frame['bytes'], readCalls=len(calls), **v))
                last = j == len(part['frames'])-1
                check(bool(calls) == (arm == 'P' or not last), 'first write')
                if calls:
                    touches = any(SOURCES[c] == f['source'] for call in calls for c in call)
                    if arm == 'P':
                        check(touches == last, 'first divergence')
                    prior.append(calls)
            check(sum(x['ms'] for x in part['frames']) <= part['ms'], 'segment time')
            if arm == 'P':
                check(part['outcome'] == 'split' and part['choice'] is None and not part['fileBytes'], 'prefix')
                prefix = prior
            elif part['outcome'] == 'written':
                execute(p, part['choice'])
                minimum = '[rules]'+''.join(f'\n{k}={vs[n]}' for (k, vs), n in zip(f['options'].items(), part['choice'], strict=True))
                check(type(part['fileBytes']) is int and len(minimum) <= part['fileBytes'] <= 512, 'submitted size')
            else:
                check(part['outcome'] == 'fields' and part['choice'] is None and not part['fileBytes'], 'rejected write')
            cost['ms'] = part['ms']
            project[arm] = dict(choice=part['choice'], outcome=part['outcome'], cost=dict(cost))
            physical.update(cost)
        check(len(set(sizes)) == 1, 'matched first continuations')
        rebuilt.append(project)
    check(physical['ms'] <= elapsed and physical['requests'] <= 60 and physical['usdE7'] <= 1800000, 'physical budget')
    physical['betweenMs'] = elapsed-physical['ms']
    physical['ms'] = elapsed
    return rebuilt, dict(physical)


def compare(scored, indices):
    totals = {'NN': Counter(), 'XY': Counter()}
    wins, losses, dual = [], [], []
    for p in indices:
        row = scored[p]
        if row['dual']:
            dual.append(p)
        for j, arm in enumerate('XY'):
            if row['delta'][j] > 0:
                wins.append([p, arm])
            if row['delta'][j] < 0:
                losses.append([p, arm])
            for label, k in [('NN', 'N'), ('XY', arm)]:
                full = row['full'][k]
                totals[label].update(full['cost'])
                totals[label].update(dict(passed=int(full['passed'][j]), rework=int(not full['passed'][j])))
    return dict(wins=wins, losses=losses, dual=dual, **{k: dict(v) for k, v in totals.items()})


def summarize(projects):
    scored = grade(projects)
    result = compare(scored, range(len(projects)))
    omit = []
    for p in range(len(projects)):
        subset = compare(scored, [j for j in range(len(projects)) if j != p])
        omit.append({k: [subset['NN'][k], subset['XY'][k]] for k in ('passed', 'nonCached', 'ms', 'usdE7')})
    n, pair = result['NN'], result['XY']
    time = 10*pair['ms'] <= 11*n['ms']
    quality = (pair['passed']-n['passed'] >= 2 and len({p for p, _ in result['wins']}) >= 2 and
               {CASES[p]['source'] for p in result['dual']} == {'history', 'outputs'} and
               10*pair['nonCached'] <= 11*n['nonCached'])
    economy = 10*pair['nonCached'] <= 9*n['nonCached'] and all(r['nonCached'][1] <= r['nonCached'][0] for r in omit)
    passed = not result['losses'] and time and (quality or economy)
    groups = {label: compare(scored, indices) for label, indices in
              [('history', [0, 2]), ('outputs', [1, 3]), ('controls', [4, 5])]}
    checks = [{k: row['full'][k]['passed'] for k in 'NXY'} for row in scored]
    return dict(result, checks=checks, groups=groups, omit=omit, quality=quality, economy=economy,
                timeWithinLimit=time, decision='REPLICATE_ON_NEW_PROJECTS' if passed else 'KEEP_BASELINE')


def packet(rows, elapsed):
    dry_bytes()
    projects, physical = account(rows, elapsed)
    return dict(study='ENV-I17', reference=REFERENCE, hashes=bindings(), resource='Proxy/'+MODEL, effort='low',
                ratesPerMillion=RATES, natural_tasks=0, production_change=False, astra_requests=0,
                provider_bill_verified=False, projects=len(CASES), matchedColumns=2*len(CASES),
                physical=physical, rows=rows, comparison=summarize(projects))


def inspect(events, proof):
    ledger = Ledger(events)
    projects = ledger.inspect()
    files, rows = [], [{} for _ in CASES]
    for e in events:
        kind = e['event']
        if kind == 'open':
            p, arm = e['p'], e['arm']
            segment = projects[p][arm]
            part = dict(ms=segment['cost']['ms'], outcome=segment['outcome'], choice=segment['choice'],
                        fileBytes=0, frames=[])
            rows[p][arm] = part
        elif kind == 'start':
            start = e['ms']
        elif kind == 'action':
            fr = segment['frames'][len(part['frames'])]
            check(not fr['siblings'], 'no sibling reads in observed writes')
            part['frames'].append(dict(ms=e['ms']-start, bytes=fr['bytes'], usage=fr['usage'], calls=fr['calls']))
        elif kind == 'finish' and 'artifact' in e:
            body = e['artifact']['content'].encode('ascii')
            files.append(dict(p=p, arm=arm, hash=sha256(body).hexdigest(), bytes=len(body), choice=parse(p, body)))
            part['fileBytes'] = len(body)
    check(proof == dict(journal=SOURCES_SHA['tasks.jsonl'], directories=sum(map(len, rows)), files=files), 'disk witness')
    result = packet(rows, ledger.clock)
    check({k: v for k, v in result['physical'].items() if k not in ('reasoning', 'betweenMs')} == ledger.physical,
          'physical reconstruction')
    for project in projects:
        for seg in project.values():
            seg['cost']['reasoning'] = sum(fr['usage'][5] for fr in seg['frames'])
    check(result['comparison'] == summarize(projects), 'path reconstruction')
    return result


def rebuild(folder):
    runner = folder.parent/'i17-live.mjs'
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
    writer.writerow('ordinal p arm step bytes ms input output cacheRead cacheWrite total reasoning usdE7 calls outcome'.split())
    ordinal = 0
    for p, parts in enumerate(data['rows']):
        for arm, part in parts.items():
            prefix = 0 if arm == 'P' else len(parts['P']['frames'])
            for j, f in enumerate(part['frames']):
                writer.writerow([ordinal, p, arm, prefix+j, f['bytes'], f['ms'], *f['usage'], charges(f['usage'])['usdE7'],
                                 ','.join(f['calls']), 'read' if f['calls'] else part['outcome']])
                ordinal += 1
    return buf.getvalue().encode()


def verify(folder=None):
    raw = PUBLIC.read_bytes()
    d = json.loads(raw)
    check(compact(packet(d['rows'], d['physical']['ms'])) == compact(d), 'public arithmetic')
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
    print('saved' if folder else 'public arithmetic', result['decision'], d['physical']['requests'], 'transports;',
          result['NN']['passed'], '->', result['XY']['passed'], 'of', d['matchedColumns'], 'checks on', len(d['rows']), 'projects')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
