"""Offline verification only. The failed continuation has no recorded HTTP status or usage."""
import argparse
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_i15 import REFERENCE, ROOT, archive, bindings as local_bindings, check, digest

PLAN = ROOT/'docs/v1.10-env-i15-plan.md'
PUBLIC = ROOT/'experiments/data/v1.10/i15-live.json'
RUNNER = '6ea8f144cccc885bd785316de4659fba496824218342d0ba4e3f22cd5339eeda'
PREFLIGHT = 'c7f4b3ade34639123e1920b6bd4462e8f81cebfaee275aa114ad0fbc71d43c53'
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
MODEL = 'Kimi-K3.1-Pro'
POLICIES = [('even', 'up'), ('first', 'last'), ('left', 'right'), ('fold', 'exact')]
TARGETS = [([2, 4, 6], [3, 4, 7]), ([3, 7], [4, 1]), ([10, 11], [11, 11]), (2, 2)]


def bindings():
    locks = local_bindings()
    name = 'experiments/data/v1.10/i15.json'
    locks[name] = digest(ROOT/name)
    check(locks[name] == '68054b8d1cc97d0966d8df1dbfe6354af21e81d97da2a71858fa2aa798b3864e', 'local data')
    locks['experiments/v1.10/i15_live_verify.py'] = digest(Path(__file__))
    return locks


def execute(p, policy):
    if policy not in POLICIES[p]:
        return None
    if p == 0:
        return [round(n/10) if policy == 'even' else (n+5)//10 for n in (25, 35, 65)]
    if p == 1:
        mapping = {}
        for k, v in [('a', 4), ('a', 6), ('b', 1), ('a', 3), ('b', 7)]:
            if k not in mapping or policy == 'last':
                mapping[k] = v
        return [mapping['a'], mapping['b']]
    if p == 2:
        return [(minutes-(policy == 'right'))//60 for minutes in (660, 661)]
    return len({s if policy == 'exact' else s.lower() for s in ('Fx', 'fx', 'Fx')})


def score(p, policy):
    value = execute(p, policy)
    return [value == target for target in TARGETS[p]]


def compact(obj):
    return json.dumps(obj, separators=(',', ':'))


def body(p, k):
    check(p in range(4) and k in list('PDEXY'), 'shape')
    fixture = json.loads(PLAN.read_text().split('```json\n')[1].split('\n```')[0])
    task, x, y = fixture['projects'][p]
    tool = fixture['tool']
    items = [dict(role='developer', content=fixture['system']),
             dict(role='user', content=[dict(type='input_text', text=task)])]
    if k in 'EXY':
        action = dict(type='function_call', call_id='call_history', name=tool['name'], status='completed', arguments='{}')
        output = {'E': [], 'X': [x], 'Y': [y]}[k]
        items.extend([action, dict(type='function_call_output', call_id='call_history', output=compact(output))])
    params = dict(model=MODEL, input=items, stream=True, store=False, max_output_tokens=768)
    if k == 'D':
        params['tools'] = [dict(type='function', **tool)]
    params.update(reasoning=dict(effort='low', summary='auto'), include=['reasoning.encrypted_content'])
    return compact(params).encode()


def shape(p, k):
    content = body(p, k)
    check(len(content) <= 2048, 'size cap')
    return dict(bytes=len(content), hash=sha256(content).hexdigest())


def fields(r):
    u = r['terminal']
    check(u['identity'] is True and u['status'] == 'completed' and r['http'] == 200, 'verified complete')
    inp, out, read, write, total, reasoning = u['counts']
    check(all(type(n) is int and n >= 0 for n in [inp, out, read, total, reasoning]) and
          (write is None or (type(write) is int and write >= 0)) and read+(write or 0) <= inp <= 4096 and
          reasoning <= out <= 768 and inp+out == total > 0, 'terminal')
    check(r['sdk'] == [inp-read-(write or 0), out, read, write or 0, total, reasoning], 'SDK normalization')
    check((2*inp+10*out)*10-18*read == 10*r['catalogMicroUsd'] <= 158720, 'catalog rate')
    check(type(r['begin']) is int and type(r['end']) is int and 0 <= r['begin'] <= r['end'] <= 360000 and
          r['end']-r['begin'] <= 45000, 'deadline')
    if r['stop'] == 'toolUse':
        check(r['k'] == 'D' and r['result'] == 'open', 'action')
    else:
        check(r['stop'] == 'stop' and r['result'] in POLICIES[r['p']], 'configuration')


def preflight_data():
    requests = {}
    for p, (order, branches) in enumerate(zip(['PD', 'DP', 'DP', 'PD'], ['EXY', 'XYE', 'YEX', 'EYX'], strict=True)):
        for k in order.replace('D', 'D'+branches):
            requests[str(p)+k] = shape(p, k)
    manifest = dict(plan=digest(PLAN), runner=RUNNER, rates=RATES, requests=requests)
    check(sha256((json.dumps(manifest, indent=2)+'\n').encode()).hexdigest() == PREFLIGHT, 'preflight digest')
    return manifest


def packet(rows, stop):
    preflight_data()
    check(stop['phase'] == 'response' and 0 < stop['elapsed'] < 360000 and stop['sent'] == len(rows) == 3,
          'stopped after response')
    check([r['k'] for r in rows] == list('PDE') and [r['ordinal'] for r in rows] == list(range(3)), 'prefix')
    for r in rows:
        check(r['p'] == 0 and r['bytes'] == shape(0, r['k'])['bytes'], 'actual shape')
    p, d, e = rows
    for r in (p, d):
        fields(r)
    check(p['stop'] == 'stop' and d['result'] == 'open' and p['end'] <= d['begin'] <= d['end'] <= stop['elapsed'], 'order')
    check(e == dict(p=0, k='E', ordinal=2, bytes=shape(0, 'E')['bytes'], http=None, terminal=None,
                    sdk=None, result=None, stop=None, catalogMicroUsd=None), 'no imputation')
    us = [r['terminal']['counts'] for r in (p, d)]
    sums = [None if None in col else sum(col) for col in zip(*us, strict=True)]
    known = dict(terminal=sums, nonCached=sum(r['sdk'][4]-r['sdk'][2] for r in (p, d)),
                 catalogMicroUsd=p['catalogMicroUsd']+d['catalogMicroUsd'])
    output = execute(0, p['result'])
    return dict(study='ENV-I15-live', reference=REFERENCE, hashes=bindings(), production_change=False,
                natural_tasks=0, astra_requests=0, resource='Proxy/'+MODEL, effort='low', ratesPerMillion=RATES,
                preflight_shapes=20, transport_entries=len(rows), verified_completions=2, unknown_usage=1,
                provider_bill_verified=False, stop=stop, rows=rows, known=known, complete_cost=None,
                first_delivery=dict(output=output, passed=score(0, p['result'])),
                completed_pairs=0, disposition='HOLD_INCOMPLETE')


def rebuild(folder):
    def read(name):
        return json.loads((folder/(name+'.json')).read_bytes())
    preflight = folder.parent/'i15-preflight.json'
    runner = folder.parent/'i15-probe.mjs'
    check(not preflight.is_symlink() and not runner.is_symlink() and digest(preflight) == PREFLIGHT and
          digest(runner) == RUNNER, 'runner or preflight')
    base = dict(plan=digest(PLAN), runner=RUNNER, rates=RATES)
    manifest = preflight_data()
    shapes = manifest['requests']
    check(json.loads(preflight.read_bytes()) == manifest, 'twenty encodings')
    check(read('start') == dict(**base, preflight=PREFLIGHT, output=768, maxRequests=20), 'limits')
    check({q.name for q in folder.iterdir()}-{'SHA256SUMS', 'result.json', 'audit.csv'} == FILES, 'batch boundary')
    rows = []
    for i, k in enumerate('PDE'):
        expected = shapes['0'+k]
        common = dict(p=0, k=k, ordinal=i, bytes=expected['bytes'])
        check(read('attempt-'+str(i)) == dict(**common, hash=expected['hash']), 'submitted bytes')
        if i == 2:
            rows.append(dict(**common, http=None, terminal=None, sdk=None, result=None, stop=None, catalogMicroUsd=None))
        else:
            r = read('evidence-'+str(i))
            check(set(r) == set(common) | {'begin', 'end', 'http', 'terminal', 'sdk', 'stop', 'catalogMicroUsd', 'result'} and
                  set(r['terminal']) == {'status', 'identity', 'counts'} and all(r[z] == v for z, v in common.items()), 'fields')
            rows.append(r)
    return packet(rows, read('stop'))


FILES = {'start.json', 'stop.json', 'attempt-0.json', 'attempt-1.json', 'attempt-2.json',
         'evidence-0.json', 'evidence-1.json'}


def audit(data):
    buf = StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    writer.writerow('ordinal stage disposition bytes total reasoning catalog_micro_usd'.split())
    for r in data['rows']:
        micro_usd = r['catalogMicroUsd']
        writer.writerow([r['ordinal'], r['k'], r['result'] or 'unknown', r['bytes'],
                         *(r['sdk'][4:] if r['sdk'] else [None, None]), micro_usd])
    return buf.getvalue().encode()


def verify(folder):
    data = json.loads(PUBLIC.read_bytes())
    check(data == packet(data['rows'], data['stop']), 'public partial arithmetic')
    if folder:
        archive(folder, FILES | {'result.json', 'audit.csv'}, PUBLIC)
        check(data == rebuild(folder) and (folder/'audit.csv').read_bytes() == audit(data), 'sealed evidence')
    print('saved' if folder else 'public', data['disposition'], data['known'], 'plus one unknown')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
