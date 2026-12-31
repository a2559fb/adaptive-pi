"""Reproduce ENV-I15 A. No online path. The oracle is the scheduled SSE, not the SDK result."""
import argparse
from collections import Counter
import csv
import gzip
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, check, digest, run
from audit_i14 import bindings as prior_bindings

REFERENCE = '1c0f961a37053eec0a1193ef166b7fda1606bea7'
PUBLIC = ROOT / 'experiments/data/v1.10/i15.json'
DESIGN = ('ok cancel timeout early failed length filter after cut missing zero partial total cache '
          'reason foreign status duplicate forward backward').split()
KNOWN = set('ok cancel timeout failed length filter after'.split())
RESOURCE = 'local-probe/shared'
LABEL = [7, 3, 4, 2, 16]
KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']


def bindings():
    locks = prior_bindings()
    for name, prefix in {
        'docs/v1.10-env-i15-plan.md': '02c2ffbeee7100c6839aaeb4ae5507e11de725235e9fb79bae24de288480a5f1',
        'experiments/data/v1.10/i14.json': '0454b30192a032280495669fada29aa4baa7d52255b6f9d5f311bb19fe2c2d56',
        'experiments/data/v1.10/i14-live.json': '4f17de859ec41f060dc8c35ee57ba5855fb0bc21bcd78e20fdb84bccb55f7b95',
        'node_modules/openai/client.mjs': '7cffd2a437dc1eda',
        'node_modules/openai/core/streaming.mjs': 'd67e6405767b3b46',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js': '14abe6fe44bc6b40',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js': 'b3a84cba157b7284',
    }.items():
        locks[name] = digest(ROOT/name)
        check(locks[name].startswith(prefix), name)
    for f in ('i15-evidence.mjs', 'i15-stream.mjs', 'audit_i15.py'):
        locks['experiments/v1.10/'+f] = digest(HERE/f)
    return locks


def vector(usage):
    return [usage[k] for k in KEYS] if usage is not None else None


def candidate_fields(name):
    """Independently predict Pi's decoding and two existing usage helpers from the wire script."""
    ended = name not in ('cut', 'early', 'failed')
    sdk = LABEL.copy()
    if not ended or name in ('missing', 'zero'):
        sdk = [0]*5
    elif name == 'partial':
        sdk[1] = 0
    elif name == 'total':
        sdk[-1] = 17
    elif name == 'cache':
        sdk[0], sdk[2] = 0, 14
    elif name == 'forward':
        sdk[1], sdk[-1] = 5, 18
    stop = {'early': 'aborted', 'cancel': 'aborted', 'timeout': 'aborted', 'failed': 'error', 'filter': 'error',
            'after': 'error', 'cut': 'error', 'length': 'length'}.get(name, 'stop')
    status = {'early': 'cancelled', 'cancel': 'cancelled', 'timeout': 'timeout'}.get(
        name, 'failed' if stop == 'error' else 'completed')
    m = sdk if sum(sdk[:4]) == sdk[4] > 0 else None
    raw = m if name not in {'length', 'filter', 'status'} else None
    return stop, status, sdk, {'N': sdk if status == 'completed' else None, 'M': m, 'R': raw}


def wire_check(wire, name):
    check(wire[0] == {'type': 'response.created', 'response': {
        'status': 'in_progress', 'id': 'repeated', 'model': 'shared'}}, 'start')
    if name in ('cut', 'early'):
        check(len(wire) == 1, 'no terminal')
        return
    check(wire[1]['type'] == 'response.output_item.done' and wire[1]['output_index'] == 0 and
          wire[1]['item']['content'] == [{'type': 'output_text', 'text': 'delivered'}], 'text block')
    outputs = {'duplicate': [3, 3], 'forward': [3, 5], 'backward': [5, 3]}.get(name, [3])
    kind = 'failed' if name == 'failed' else 'incomplete' if name in {'length', 'filter'} else 'completed'
    check(len(wire) == 2+len(outputs)+(name == 'after'), 'event count')
    if name == 'after':
        check(wire[-1]['type'] == 'error', 'late error')
    for i, out in enumerate(outputs):
        e = wire[i+2]
        r = e['response']
        check(e['type'] == 'response.'+kind and r['status'] == ('in_progress' if name == 'status' else kind) and
              r['model'] == ('other' if name == 'foreign' else 'shared') and r['id'] == 'repeated', 'terminal')
        if kind == 'incomplete':
            check(r['incomplete_details']['reason'] == ('content_filter' if name == 'filter' else 'max_output_tokens'), 'reason')
        if name == 'missing':
            check('usage' not in r, 'missing')
            continue
        u = r['usage']
        expected = [13, out, 4, 2, 13+out, 2]
        for script, slot, replacement in [('cache', 2, 14), ('total', 4, 17), ('partial', 1, None), ('reason', 5, 8)]:
            if script == name:
                expected[slot] = replacement
        details = u['input_tokens_details']
        check([u['input_tokens'], u.get('output_tokens'), details['cached_tokens'], details['cache_write_tokens'],
               u['total_tokens'], u['output_tokens_details']['reasoning_tokens']] ==
              ([0]*6 if name == 'zero' else expected), 'script vector')


def balance(book, v):
    b, a = book['budget'], book['envelope']
    check(not (b['outstandingReservations'] or b['active'] or b['reservedTokens'] or b['reservedRequests'] or
               a['reservedRequests'] or a['reservedTotalTokens']) and a['childRequests'] == b['requestsUsed'] == 1,
          'residual reservation')
    count = (1, v[4], v[0]+v[1]+v[3], 0) if v else (1, 0, 0, 1)
    check((b['requestsUsed'], b['tokensSettled'], b['nonCachedTokensSettled'], b['unknownTokenSettlements']) == count,
          'runtime')
    check(set(a['byResource']) == {RESOURCE}, 'account target')
    for s in (a, a['byResource'][RESOURCE]):
        check((s['requests'], s['totalTokens'], s['nonCachedTokens'], s['unknownTokenEvents']) == count, 'task')


def inspect(t, name):
    check(t['name'] == name and t['attempts'] == 1 and t['observed'] == t['wire'], 'transport and callback sequence')
    wire_check(t['wire'], name)
    log = ['enter', 'transport'] + [e['type'] for e in t['wire']]
    if name in {'early', 'cancel', 'timeout'}:
        log.append('signal')
    stop, status, sdk, expected = candidate_fields(name)
    log += ['sdk', 'receipt'] + (['child'] if status == 'completed' else [])
    check(log == t['log'], 'control sequence')
    a = t['sdkEnd']
    check(a['provider']+'/'+a['model'] == RESOURCE and a['stop'] == stop and
          [a['usage'][k] for k in ('input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens')] == sdk, 'sdk result')
    start, end = map(json.loads, t['trace'].splitlines())
    receipt = t['receipt']
    for k in ('spanId', 'traceId', 'taskId', 'resourceId'):
        check(start[k] == end[k] == receipt[k] and receipt[k], 'binding')
    check(receipt['resourceId'] == RESOURCE and receipt['taskId'] == 'trial' and start['status'] == 'running' and
          start['type'] == end['type'] == 'inference' and receipt['status'] == end['status'] == status, 'execution')
    result = t['answer']
    if status == 'completed':
        check(result['span'] == receipt['spanId'] and result['delivered'] and 'rejected' not in result, 'delivery')
    else:
        check(result == {'rejected': 'provider_error' if status == 'failed' else status}, 'rejection')
    for u in (result.get('usage'), end.get('usage'), receipt.get('usage'), t.get('child')):
        check(vector(u) == expected['N'], 'native vector')
    balance(t, expected['N'])
    arms = {}
    for k in 'NMRB':
        book = t['accounts'][k]
        v = vector(book['usage'])
        if k != 'B':
            check(v == expected[k], 'helper result')
        if k == 'B' and v is not None:
            check(set(book['usage']) == set(KEYS+['reasoningTokens']) and book['usage']['reasoningTokens'] == 2,
                  'bound fields')
        balance(book, v)
        allowed = [v is not None and v[4]+n <= 30 for n in (1, 15)]
        check(book['next'] == [[a, a] for a in allowed], 'admission')
        arms[k] = dict(vector=v, next=allowed)
    return dict(name=name, stop=stop, status=status, sdk=sdk, truth=LABEL if name in KNOWN else None, arms=arms)


def grade(v, truth):
    if v == truth:
        return 'retained' if truth else 'unknown'
    if not truth:
        return 'unwarranted'
    return 'wrong' if v else 'lost'


def summarize(rows):
    check([r['name'] for r in rows] == DESIGN, 'design')
    counts = {k: Counter() for k in 'NMRB'}
    for row in rows:
        name = row['name']
        stop, status, sdk, refs = candidate_fields(name)
        truth = LABEL if name in KNOWN else None
        check((row['stop'], row['status'], row['sdk'], row['truth']) == (stop, status, sdk, truth), 'truth')
        for k, c in counts.items():
            v = row['arms'][k]['vector']
            check(k == 'B' or v == refs[k], 'reference')
            c[grade(v, truth)] += 1
            for i, n in enumerate([1, 15]):
                ok = row['arms'][k]['next'][i]
                check(ok is (v is not None and v[4]+n <= 30), 'gate')
                if ok and (not truth or truth[4]+n > 30):
                    c['over_'+str(n)] += 1
                if not ok and truth and truth[4]+n <= 30:
                    c['blocked_'+str(n)] += 1
    return counts


def rebuild(folder):
    rows = []
    buf = StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    writer.writerow('case arm status truth total next1 next15 grade'.split())
    for i, name in enumerate(DESIGN):
        t = json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes()))
        row = inspect(t, name)
        truth = row['truth']
        for arm, a in row['arms'].items():
            v = a['vector']
            writer.writerow([name, arm, row['status'], truth and truth[4], v and v[4], *a['next'], grade(v, truth)])
        rows.append(row)
    return dict(study='ENV-I15-local', rows=rows, counts=summarize(rows)), buf.getvalue().encode()


def collect(tmp, folder):
    for i in range(len(DESIGN)):
        data = (tmp/'checks'/f'{i}.json.gz').read_bytes()
        check(json.loads(gzip.decompress(data))['trace'].encode() == (tmp/f'trace-{i}.jsonl').read_bytes(), 'trace bytes')
        with (folder/f'{i}.json.gz').open('xb') as f:
            f.write(data)
    return rebuild(folder)


def archive(folder, files, public):
    check(not folder.is_symlink() and {p.name for p in folder.iterdir()} == files | {'SHA256SUMS'} and
          all(p.is_file() and not p.is_symlink() for p in folder.iterdir()), 'private files')
    for line in (folder/'SHA256SUMS').read_text().splitlines():
        h, name = line.split('  ')
        check(name in files and digest(folder/name) == h, 'integrity')
        files.remove(name)
    check(not files and (folder/'result.json').read_bytes() == public.read_bytes(), 'reference bytes')


def verify(folder):
    d = json.loads(PUBLIC.read_bytes())
    check(d['hashes'] == bindings() and d['reference'] == REFERENCE and d['counts'] == summarize(d['rows']) and
          not (d['model_requests'] or d['natural_tasks'] or d['production_change']), 'published inputs')
    if folder:
        archive(folder, {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(len(DESIGN))}, PUBLIC)
        result, audit = rebuild(folder)
        check(all(d[k] == v for k, v in result.items()) and audit == (folder/'audit.csv').read_bytes(), 'rebuild')
    print('saved' if folder else 'public', d['counts'])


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
        sys.stdout.buffer.write(run('i15-stream.mjs', REFERENCE, len(DESIGN), collect, bindings, opt.retain))
