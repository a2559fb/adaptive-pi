"""Run or verify the offline, controlled consult study. Never launches an online request."""
import argparse
from collections import Counter
import csv
import gzip
from io import StringIO
from itertools import product
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, check, digest, run

REFERENCE = '90db5320a13b5b23fd564c91d6f68faf900dd5ed'
PUBLIC = ROOT / 'experiments/data/v1.10/i14.json'
SCRIPTS = 'ordered reverse equal cancel timeout error retry zero pre limit'.split()
DESIGN = list(product(SCRIPTS, [False, True], [False, True], 'JK'))
A, B = 'left/same', 'right/same'


def bindings():
    locks = {}
    for name, prefix in {
        'docs/v1.10-env-i14-plan.md': '4dfcf3c3606b55bf6f9b6b79dda89da985b4a5ad2ef80d43b90dc13caf909129',
        'experiments/data/v1.10/i13.json': 'eecd72131a50a4e647d966d9aa71a4e2a8336cf3fb9194c2f72e510d540fe3d4',
        'src/runtime/agent-manager.ts': '30c03e508daed21d', 'src/runtime/handoff.ts': 'be9888574a59e71c',
        'src/telemetry/inference.ts': 'ae0af87d8295971e', 'src/adapters/pi-session.ts': '4e4f8f8c4102c5e6',
        'src/resources/budget.ts': 'd367a87f1c20ae6e', 'src/telemetry/trace.ts': '7f123fdddfcf35c0',
        'src/resources/registry.ts': 'f9502453126210a6', 'src/telemetry/usage.ts': 'fba40b7d4e25eecd',
        'src/runtime/task-envelope.ts': '68237e2fcdcd4fd4', 'experiments/v1.10/i12_sandbox.py': '11e64613c1647606',
        'node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js': 'e1fda34a4e82e106',
        'node_modules/@earendil-works/pi-ai/dist/api/lazy.js': '8b8cdd13fdc49ff6',
    }.items():
        locks[name] = digest(ROOT / name)
        check(locks[name].startswith(prefix), name)
    for name in ('audit_i14.py', 'i14-consult.mjs'):
        locks['experiments/v1.10/' + name] = digest(HERE / name)
    return locks


def vector(obj, raw=False):
    if 'usage' not in obj:
        return None
    keys = ('input', 'output', 'cacheRead', 'cacheWrite')
    u = obj['usage']
    return [u[k if raw else k+'Tokens'] for k in keys] + [u['totalTokens']]


def counts(rows):
    labels = [r['label'] for r in rows if r['label'] is not None]
    return len(rows), sum(labels), sum(n-4 for n in labels if n), len(rows)-len(labels)


def budgets(e, settled, active):
    b, a = e['budget'], e['envelope']
    check(a['reservedRequests'] == b['active'] == b['outstandingReservations'] == active, 'open reservations')
    check(b['requestsUsed'] == len(settled)+active and not a['rootRequests'] and a['childRequests'] == len(settled), 'claims')
    check((b['requestsUsed']-active, b['tokensSettled'], b['nonCachedTokensSettled'], b['unknownTokenSettlements'])
          == counts(settled), 'runtime budget')
    check(set(a['byResource']) == {r['resource'] for r in settled}, 'envelope resource set')
    for key, snap in [(None, a), *a['byResource'].items()]:
        check((snap['requests'], snap['totalTokens'], snap['nonCachedTokens'], snap['unknownTokenEvents'])
              == counts([r for r in settled if not key or r['resource'] == key]), 'resource or task budget')


def inspect(t, index):
    name, change, other, arm = DESIGN[index]
    check((t['name'], t['change'], t['other'], t['arm']) == DESIGN[index], 'schedule')
    events = t['events']
    trace = list(map(json.loads, t['trace'].splitlines()))

    def all_of(kind):
        return [e for e in events if e['type'] == kind]

    def slots(kind):
        return [e['n'] for e in all_of(kind)]

    resource = [A, B if other else A]
    current = [B, 2] if change else [A, 1]
    check(slots('intent') == [0, 1] and [e['control'] for e in all_of('intent')] == [[A, 1], current], 'control schedule')
    check([e['resource'] for e in all_of('intent')] == resource, 'resource schedule')
    entered = [1] if name == 'pre' else [0] if name == 'limit' else [0, 1]
    order = entered if name in ('ordered', 'retry') else entered[::-1]
    check(slots('enter') == slots('ready') == entered and slots('bottom') == slots('receipt') == order, 'barriers')
    check(slots('signal') == ([0] if name in ('cancel', 'timeout') else []), 'abort signal')
    if slots('signal'):
        check(events.index(all_of('signal')[0]) < events.index(all_of('intent')[1]), 'cancel before second')
    claims = [e for e in trace if e['type'] == 'inference' and e['status'] == 'running']
    ends = [e for e in trace if e['type'] == 'inference' and e['status'] != 'running']
    transfers = [e for e in trace if e['type'] == 'handoff']
    check(len(claims) == len(ends) == len(entered) and len(transfers) == int(change) and
          len(trace) == len(claims)+len(ends)+len(transfers), 'trace counts')
    if change:
        h = transfers[0]
        check(h['status'] == 'completed' and h['resourceId'] == B and h['metadata']['fromResourceId'] == A and
              h['metadata']['controlVersion'] == 2 and h['metadata']['toResourceId'] == B, 'handoff')
    issued = dict(zip(entered, claims, strict=True))
    for field in ('traceId', 'spanId'):
        check(len({e[field] for e in claims}) == len(entered), 'unique dispatch')
    for n, e in zip(entered, all_of('enter'), strict=True):
        check(e['resource'] == issued[n]['resourceId'] == resource[n] and e['control'] == all_of('intent')[n]['control'],
              'admission binding')
    settled, child = [], []
    fifo = entered.copy()
    per_resource = entered.copy()
    for n, bottom, item, end in zip(order, all_of('bottom'), all_of('receipt'), ends, strict=True):
        receipt = item['receipt']
        check(receipt['parentSpanId'] == 'one-parent' and receipt['taskId'] == 'local', 'shared parent')
        check(all(issued[n][k] == end[k] == receipt[k] for k in ('taskId', 'resourceId', 'traceId', 'spanId', 'parentSpanId')),
              'receipt binding')
        expected = {'cancel': 'cancelled', 'timeout': 'timeout', 'error': 'failed', 'retry': 'failed'}.get(name, 'completed') if n == 0 else 'completed'
        check(receipt['status'] == end['status'] == expected and bottom['error'] == (expected == 'failed'), 'status')
        now = [A, 1] if not n and name == 'retry' else current
        check(item['control'] == now, 'arrival generation')
        output = 3 if not n or name == 'equal' else 5
        raw = vector(bottom, True)
        expected_raw = [7, output, 4, 2, 13+output]
        if name == 'zero' and not n:
            expected_raw = [0]*5
        if arm == 'J' and expected == 'failed':
            expected_raw = None
        check(raw == expected_raw, 'terminal label')
        used = vector(receipt)
        check(used == vector(end) and (used is None or used == raw), 'trace label')
        check('rawUsage' not in receipt.get('usage', {}) and 'summary' not in receipt, 'receipt minimization')
        if expected == 'completed':
            [result] = [e for e in all_of('success') if e['n'] == n]
            check(result['span'] == receipt['spanId'] and result['trace'] == receipt['traceId'] and
                  vector(result) == used, 'caller result')
        else:
            [reject] = [e for e in all_of('reject') if e['n'] == n]
            check(reject['code'] == (('provider_error' if arm == 'K' else 'Error') if expected == 'failed' else expected), 'caller error')
        if used is not None:
            child.append((resource[n], used, 'consult'))
        local = next(k for k in per_resource if resource[k] == resource[n])
        per_resource.remove(local)
        settled.append(dict(n=n, resource=resource[n], version=all_of('intent')[n]['control'][1], arrival=now[1],
                            status=expected, bottom=raw[-1] if raw else None, label=used[-1] if used else None,
                            fifo=fifo.pop(0) == n, resource_fifo=local == n))
        budgets(item, settled, len(entered)-len(settled) if name != 'retry' else 0)
    check(len(all_of('success')) + len(all_of('reject')) == 2, 'caller count')
    if name in ('pre', 'limit'):
        check(all_of('reject')[0]['code'] == ('cancelled' if name == 'pre' else 'budget_exceeded'), 'preflight')
    check(child == [(e['resource'], vector(e), e['kind']) for e in all_of('child')], 'usage observer')
    overlap = all_of('overlap')[0]
    budgets(overlap, settled[:1] if name == 'retry' else [], len(entered)-int(name == 'retry'))
    budgets(events[-1], settled, 0)
    check(events[-1]['type'] == 'end' and events[-1]['control'] == current, 'final control')
    check(t['replay'] == t['summary'] and set(t['summary']) == {resource[n] for n in entered}, 'replay')
    for k, summary in t['summary'].items():
        group = [r for r in settled if r['resource'] == k]
        count, tokens, _, missing = counts(group)
        freq = Counter(r['status'] for r in group)
        check(count == summary['requests'] and summary['missingUsageEvents'] == missing and
              summary['usage'].get('totalTokens', 0) == tokens and all(summary[s] == freq[s] for s in
              ('completed', 'cancelled', 'timeout', 'failed')), 'summary')
    for r in settled:
        r['resource'] = 'A' if r['resource'] == A else 'B'
    return dict(name=name, change=change, other=other, arm=arm, held=overlap['envelope']['reservedRequests'],
                unknown=events[-1]['envelope']['unknownTokenEvents'], child=len(child), settled=settled)


def rebuild(folder):
    rows = []
    out = StringIO()
    writer = csv.writer(out, lineterminator='\n')
    writer.writerow('project name change other arm ordinal n resource version arrival status bottom label fifo resource_fifo'.split())
    for i in range(len(DESIGN)):
        t = json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes()))
        row = inspect(t, i)
        for j, r in enumerate(row['settled']):
            writer.writerow([i, *DESIGN[i], j, *r.values()])
        rows.append(row)
    return dict(study='ENV-I14-local', rows=rows), out.getvalue().encode()


def collect(tmp, folder):
    for i in range(len(DESIGN)):
        data = (tmp/'checks'/f'{i}.json.gz').read_bytes()
        check(json.loads(gzip.decompress(data))['trace'].encode() == (tmp/f'case-{i}'/'trace.jsonl').read_bytes(), 'trace bytes')
        with (folder/f'{i}.json.gz').open('xb') as f:
            f.write(data)
    return rebuild(folder)


def verify(folder):
    data = json.loads(PUBLIC.read_bytes())
    check(data['hashes'] == bindings() and data['reference'] == REFERENCE, 'inputs')
    if folder:
        names = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(len(DESIGN))}
        check({p.name for p in folder.iterdir()} == names | {'SHA256SUMS'} and
              not any(p.is_symlink() for p in folder.iterdir()), 'private files')
        for line in (folder/'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in names and digest(folder/name) == h, 'integrity')
            names.remove(name)
        packet, csv_bytes = rebuild(folder)
        check(not names and (folder/'result.json').read_bytes() == PUBLIC.read_bytes() and
              packet['rows'] == data['rows'] and (folder/'audit.csv').read_bytes() == csv_bytes, 'reconstruction')
    check([(r['name'], r['change'], r['other'], r['arm']) for r in data['rows']] == DESIGN, 'matrix')
    for arm in 'JK':
        rs = [r for r in data['rows'] if r['arm'] == arm]
        s = [e for r in rs for e in r['settled']]
        print(arm, len(s), 'settled;', sum(e['fifo'] for e in s), 'FIFO;', sum(e['resource_fifo'] for e in s),
              'within resource;', sum(r['unknown'] for r in rs), 'reported unknown;',
              sum(bool(e['bottom']) for e in s), 'positive input labels;', sum(bool(e['label']) for e in s), 'retained')
    print('private reconstruction checked' if folder else 'public only')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    option = parser.add_mutually_exclusive_group()
    option.add_argument('--retain', type=Path)
    option.add_argument('--saved', type=Path)
    option.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if args.saved or args.verify:
        verify(args.saved)
    else:
        sys.stdout.buffer.write(run('i14-consult.mjs', REFERENCE, len(DESIGN), collect, bindings, args.retain))
