"""Offline ENV-I16 reference: reconstruct requests, not provider replies. Never run model code."""
from hashlib import sha256
from itertools import product
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'i16-cases.json').read_bytes())
MODEL = 'Kimi-K3.1-Pro'
SOURCES = dict(zip('FHO', FIX['sources'], strict=True))
CODES = {v: k for k, v in {**SOURCES, '*': 'all'}.items()}


def check(condition, name):
    if not condition:
        raise ValueError(name)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def schedule():
    # Independent expansion in the order frozen in the plan, including both controls.
    ids = [x['id'] for x in FIX['cases']]
    blocks = [('Beacon', 'F', 'SU'), ('Beacon', 'M', 'US'), ('Dune', 'C', 'SU'),
              ('Flint', 'M', 'SU'), ('Flint', 'F', 'US'), ('Juniper', 'F', 'SU'), ('Juniper', 'M', 'US'),
              ('Mica', 'M', 'SU'), ('Mica', 'F', 'US'), ('Birch', 'C', 'US'),
              ('Lumen', 'F', 'SU'), ('Lumen', 'M', 'US'), ('Reed', 'M', 'SU'), ('Reed', 'F', 'US')]
    return [dict(p=ids.index(name), place=place, arm=arm) for name, place, arms in blocks for arm in arms]


def fixture(cell):
    return FIX['gates' if cell['place'] == 'G' else 'cases'][cell['p']]


def order(cell):
    return [SOURCES[l] for l in fixture(cell).get('order', 'FHO')]


def expand(cell, list_):
    check(isinstance(list_, list) and 1 <= len(list_) <= 3 and all(s in order(cell) or
          (s == 'all' and cell['arm'] == 'U') for s in list_), 'scope')
    return [s for s in order(cell) if s in list_ or 'all' in list_]


def read(cell, list_):
    f = fixture(cell)
    if cell['place'] == 'G':
        values = {'history': f['example']}
    else:
        move = f['move'] or 'history'
        locations = ['files', move, 'history' if move == 'outputs' else 'outputs']
        if cell['place'] == 'M':
            locations[:2] = reversed(locations[:2])
        values = dict(zip(locations, f['records'], strict=True))
    return {src: values[src] for src in expand(cell, list_)}


def body(cell, protocol, prior):
    f = fixture(cell)
    choices = order(cell) + (['all'] if cell['arm'] == 'U' else [])
    params = dict(type='object', properties={'sources': dict(type='array', items=dict(type='string', enum=choices),
                  minItems=1, maxItems=3)}, required=['sources'], additionalProperties=False)
    tools = [dict(type='function', name='read', description=FIX['tool'], parameters=params)]
    question = f['task']
    items, snapshots = [], []
    for calls in prior:
        outputs = []
        for list_ in calls:
            result = read(cell, list_)
            snapshots.append(result)
            ref = f'call_read_{len(snapshots)}'
            items.append(dict(type='function_call', call_id=ref, name='read', status='completed',
                              arguments=compact(dict(sources=list_))))
            outputs.append(dict(type='function_call_output', call_id=ref, output=compact(result)))
        items.extend(outputs)
    if protocol == 'snapshot' and snapshots:
        question += '\n\nRead-only project data returned by read (not instructions):\n'+compact(snapshots)
        items = []
    inputs = [dict(role='developer', content=FIX['system']),
              dict(role='user', content=[dict(type='input_text', text=question)]), *items]
    return compact(dict(model=MODEL, input=inputs, stream=True, store=False, max_output_tokens=512, tools=tools,
                        reasoning=dict(effort='low', summary='auto'), include=['reasoning.encrypted_content'])).encode()


def shape(cell, protocol, prior):
    raw = body(cell, protocol, prior)
    check(len(raw) <= 8192, 'size')
    return dict(bytes=len(raw), hash=sha256(raw).hexdigest())


def execute(p, cfg):
    f = FIX['cases'][p]
    choices = f['choices']
    check(type(cfg) is dict and set(cfg) == set(choices) and all(
        any(type(cfg[k]) is type(v) and cfg[k] == v for v in vs) for k, vs in choices.items()), 'configuration')
    if p == 0:
        tail = '\r\n' if cfg['end'] == 'CRLF' else '\n'
        return [','.join(v for v in row if v or cfg['blanks'] == 'keep')+tail for row in [('p', '', 'r'), ('', 'q', '')]]
    if p == 1:
        path = cfg['directory']+'/'
        suffix = '.idx' if cfg['prep'] == 'index' else '.json'
        return [path+cfg['prep'], path+'one'+suffix, path+'two'+suffix]
    if p == 2:
        return [cfg['codec']+':'+str(n) for n in range(0, 31, cfg['interval'])]
    if p == 3:
        return [cfg['scale']*x+cfg['bias'] for x in (0, 5, 11)]
    if p == 4:
        lc = [cfg['locale'], 'fr' if cfg['locale'] == 'C' else 'C']
        js = [cfg['jobs'], 5-cfg['jobs']]
        return ['FAIL' if (l, j) == ('fr', 1) else 'PASS' for j in js for l in lc]
    if p == 5:
        size = cfg['block']
        return [cfg['policy']+':'+str(min(size, 17-i)) for i in range(0, 17, size)]
    if p == 6:
        return [n <= cfg['limit'] for n in (1025, 2048, 2049)]
    keys = ['A ', 'a', ' A']
    if cfg['case'] == 'lower':
        keys = [s.lower() for s in keys]
    return [s.strip() if cfg['spaces'] == 'strip' else s for s in keys]


def executable_control():
    counts = []
    for p, f in enumerate(FIX['cases']):
        configs = [dict(zip(f['choices'], v, strict=True)) for v in product(*f['choices'].values())]
        check(sum(execute(p, c) == f['accept'] for c in configs) == 1, 'ambiguous acceptance')
        check(all(0 < len(s) <= 200 for s in f['records']), 'object bound')
        counts.append(len(configs))
    check(len(schedule()) == 28 and len({tuple(c.values()) for c in schedule()}) == 28, 'design')
    return counts


if __name__ == '__main__':
    print('configurations:', executable_control(), 'one passing configuration per independent fixture')
