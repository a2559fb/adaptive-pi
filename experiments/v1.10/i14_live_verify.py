"""Read-only arithmetic and evidence audit of the two recorded calls. No online mode."""
import argparse
import json
from hashlib import sha256
from math import isclose
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import ROOT, check, digest
from audit_i14 import REFERENCE, bindings as local_bindings

PUBLIC = ROOT/'experiments/data/v1.10/i14-live.json'
MODEL = 'Kimi-K3.1-Pro'
RESOURCE = 'Proxy/' + MODEL
RUNNER = 'a8cf9f79fe5202de5371554e2a3ef7bcac8790ab59411b1aec0f4c31d35da70e'
RATE = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'reasoningTokens']


def bindings():
    locks = local_bindings()
    for name, h in {
        'experiments/data/v1.10/i14.json': '0454b30192a032280495669fada29aa4baa7d52255b6f9d5f311bb19fe2c2d56',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js': '14abe6fe44bc6b40268c44c6d7372ae46bb23662db95be8b28d3d0cb905636dd',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js': 'b3a84cba157b7284d56ecf1b32d5204076d93e41668a7f05a747d069bbff9e43',
    }.items():
        check(digest(ROOT/name) == h, name)
        locks[name] = h
    locks['experiments/v1.10/i14_live_verify.py'] = digest(Path(__file__))
    return locks


def verify_call(row):
    inp, out, read, write, total, reasoning = row['terminal']
    check(all(type(n) is int and n >= 0 for n in row['terminal']) and read+write <= inp <= 4096 and
          reasoning <= out <= 512 and total == inp+out > 0, 'provider vector')
    vector = [inp-read-write, out, read, write, total, reasoning]
    check(all(row[k] == vector for k in ('sdk', 'caller', 'receipt', 'child', 'trace')), 'per-call normalization')
    expected = 2*vector[0] + 10*out + 0.2*read + 2*write
    check(isclose(row['catalogMicroUsd'], expected) and 0 <= expected <= 13312, 'catalog estimate')
    check(row['http'] == 200 and row['correct'] and row['bodyBytes'] <= 1536, 'completed fixture')
    return vector


def totals(rows):
    check(len(rows) == 2, 'call count')
    acc = [0]*6
    for i, row in enumerate(rows):
        acc = [a+b for a, b in zip(acc, verify_call(row), strict=True)]
        check(row['summary'] == acc and row['runtime'] == row['task'] ==
              [i+1, acc[4], acc[4]-acc[2], 0], 'cumulative ledgers')
    return dict(input=acc[0], output=acc[1], cacheRead=acc[2], cacheWrite=acc[3], total=acc[4],
                reasoningWithinOutput=acc[5], catalogMicroUsd=sum(r['catalogMicroUsd'] for r in rows))


def body_bytes(meta):
    raw = (ROOT/'docs/v1.10-env-i14-plan.md').read_text().split('```text\n')[1].split('\n```')[0].splitlines()
    check([meta['systemPrompt'], meta['prompt']] == raw, 'prompt binding')
    body = dict(model=MODEL, input=[dict(role='developer', content=raw[0]),
                dict(role='user', content=[dict(type='input_text', text=raw[1])])],
                stream=True, store=False, max_output_tokens=512, reasoning=dict(effort='low', summary='auto'),
                include=['reasoning.encrypted_content'])
    return json.dumps(body, separators=(',', ':')).encode()


def rebuild(folder):
    locks = bindings()
    meta = json.loads((folder/'start.json').read_bytes())
    check(meta['plan'] == locks['docs/v1.10-env-i14-plan.md'] and meta['runner'] == RUNNER and
          meta['rates'] == RATE and meta['maxRequests'] == 2 and meta['output'] == 512, 'frozen inputs')
    check(json.loads((folder/'stop.json').read_bytes()) == {'phase': 'complete', 'sent': 2}, 'batch complete')
    wire = body_bytes(meta)
    trace = list(map(json.loads, (folder/'trace.jsonl').read_bytes().splitlines()))
    check(len(trace) == 4 and len({e['spanId'] for e in trace}) == len({e['traceId'] for e in trace}) == 2, 'span count')
    rows = []

    def vector(u):
        return [u[k] for k in KEYS]

    for i in (0, 1):
        attempt = json.loads((folder/f'attempt-{i}.json').read_bytes())
        r = json.loads((folder/f'evidence-{i}.json').read_bytes())
        check(attempt == dict(attempt=i+1, bodyHash=sha256(wire).hexdigest(), bytes=len(wire)) and
              r['bytes'] == len(wire) and r['index'] == i and r['checked'], 'wire evidence')
        start, end = trace[2*i:2*i+2]
        c, reply = r['receipt'], r['outcome']
        check(start['status'] == 'running' and end['status'] == c['status'] == 'completed' and
              start['type'] == end['type'] == 'inference' and start['metadata']['effort'] == 'low', 'trace state')
        for k in ('spanId', 'traceId', 'resourceId'):
            check(start[k] == end[k] == c[k] == reply[k], 'response binding')
        check(start['taskId'] == c['taskId'] == end['taskId'] == 'ledger' and
              start['parentSpanId'] == c['parentSpanId'] == end['parentSpanId'] == 'same-parent', 'group')
        check(r['terminal']['model'] == 'same' and r['terminal']['completed'] and r['sdk']['identity'] and
              r['sdk']['ok'] and not r.get('duplicate') and r['child']['kind'] == 'consult' and
              r['child']['resource'] == c['resourceId'] == RESOURCE, 'resource and terminal')
        check(r['correct'] and r['answer'] == dict(attempts=3, jobs=2, tokens=11+17+13), 'answer')
        sdk = r['sdk']['usage']
        check(not sdk['cost'].get('totalFromProvider'), 'catalog only')
        amount = sdk['cost']['total']
        for evidence in (reply, c, r['child'], end):
            check(isclose(evidence['usage']['costUsd'], amount), 'cost binding')
        b, a, stats = r['budget'], r['envelope'], r['stats'][RESOURCE]
        check(not (b['active'] or b['outstandingReservations'] or a['reservedRequests']) and
              stats['requests'] == stats['completed'] == i+1 and not stats['missingUsageEvents'], 'settled')
        check(a['requests'] == a['byResource'][RESOURCE]['requests'] == a['childRequests'] and
              a['totalTokens'] == a['byResource'][RESOURCE]['totalTokens'], 'per-resource')
        row = dict(bodyBytes=len(wire), http=r['status'], correct=True, terminal=r['terminal']['counts'],
                   sdk=[sdk[k] for k in ('input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'reasoning')],
                   caller=vector(reply['usage']), receipt=vector(c['usage']), child=vector(r['child']['usage']),
                   trace=vector(end['usage']), summary=vector(stats['usage']),
                   runtime=[b[k] for k in ('requestsUsed', 'tokensSettled', 'nonCachedTokensSettled', 'unknownTokenSettlements')],
                   task=[a[k] for k in ('requests', 'totalTokens', 'nonCachedTokens', 'unknownTokenEvents')],
                   catalogMicroUsd=round(amount*1e6, 3))
        rows.append(row)
        check(all(isclose(x*1e6, sum(t['catalogMicroUsd'] for t in rows)) for x in
                  (a['costUsd'], b['costSettled'], stats['usage']['costUsd'])), 'cumulative catalog estimate')
    return dict(study='ENV-I14-live', reference=REFERENCE, hashes=locks, resource=RESOURCE, effort='low',
                model_requests=2, astra_requests=0, natural_tasks=0, production_change=False, distinct_spans=2,
                input_identical=True, provider_bill_verified=False, ratesPerMillion=RATE, rows=rows, totals=totals(rows))


def audit(packet):
    lines = ['ordinal,input,output,cache_read,cache_write,total,reasoning_within_output,catalog_micro_usd']
    for i, row in enumerate(packet['rows'], 1):
        lines.append(','.join(map(str, [i, *verify_call(row), row['catalogMicroUsd']])))
    return ('\n'.join(lines)+'\n').encode()


def saved(folder):
    files = {'start.json', 'trace.jsonl', 'stop.json', 'result.json', 'audit.csv'} | {
        f'{name}-{i}.json' for name in ('attempt', 'evidence') for i in (0, 1)}
    check({p.name for p in folder.iterdir()} == files | {'SHA256SUMS'} and
          not any(p.is_symlink() for p in folder.iterdir()), 'archive shape')
    for line in (folder/'SHA256SUMS').read_text().splitlines():
        h, name = line.split('  ')
        check(name in files and digest(folder/name) == h, 'integrity')
        files.remove(name)
    check(not files and (folder/'result.json').read_bytes() == PUBLIC.read_bytes() and
          rebuild(folder) == json.loads(PUBLIC.read_bytes()) and
          audit(json.loads(PUBLIC.read_bytes())) == (folder/'audit.csv').read_bytes(), 'reconstruction')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    args = parser.parse_args()
    packet = json.loads(PUBLIC.read_bytes())
    check(packet['hashes'] == bindings() and packet['reference'] == REFERENCE and
          packet['ratesPerMillion'] == RATE and packet['resource'] == RESOURCE and packet['effort'] == 'low' and
          packet['model_requests'] == packet['distinct_spans'] == 2 and packet['input_identical'] and
          not packet['provider_bill_verified'] and not packet['astra_requests'] and
          totals(packet['rows']) == packet['totals'], 'public audit')
    if args.saved:
        saved(args.saved)
    print('private evidence checked' if args.saved else 'public arithmetic only', packet['totals'])
