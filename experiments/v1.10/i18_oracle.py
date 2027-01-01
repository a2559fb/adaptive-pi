"""Independent reference and exact request rendering. No model calls or execution of generated code."""
from configparser import ConfigParser
from datetime import date
from hashlib import sha256
from itertools import product
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'i18-cases.json').read_bytes())
CASES = FIX['cases']
MODEL = 'Kimi-K3.1-Pro'
SOURCES = {'F': 'files', 'H': 'history', 'O': 'outputs'}
SCHEDULE = [(p, a) for p in range(8) for a in ('NR' if p % 2 == 0 else 'RN')]
SCRIPTS = dict(read=[['FHO']], local=[['V'], ['F']], together=[['F', 'V', 'HO']],
               repeat=[['HF'], ['V', 'V'], ['O']], direct=[])


def check(condition, why):
    if not condition:
        raise ValueError(why)


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def parse(p, body):
    check(len(body) <= 512 and all(32 <= v <= 126 or v in (9, 10) for v in body.replace(b'\r\n', b'\n')), 'bytes')
    parser = ConfigParser(delimiters=('=',), interpolation=None, comment_prefixes=())
    parser.optionxform = str
    lines = [s.strip() for s in body.decode('ascii').splitlines() if s.strip()]
    opts = CASES[p]['options']
    check(len(lines) == 3 and lines[0] == '[rules]' and all(s.count('=') == 1 for s in lines[1:]), 'syntax')
    parser.read_string('\n'.join(lines))
    check(parser.sections() == ['rules'] and set(parser['rules']) == opts.keys(), 'fields')
    return [vs.index(parser['rules'][key]) for key, vs in opts.items()]


def apply(p, choice, x):
    check(len(choice) == 2 and all(type(c) is int and c in (0, 1) for c in choice), 'configuration')
    a, b = (vs[k] for vs, k in zip(CASES[p]['options'].values(), choice, strict=True))
    if p == 0:
        fmt = ('%Y.%m.%d' if a == 'ymd' else '%d.%m.%Y')
        return date.fromisoformat(x).strftime(fmt if b == 'dot' else fmt.replace('.', '_'))
    if p == 1:
        return [(n+int(a)-1)//int(b)+1 for n in x]
    if p == 2:
        visible = range(2) if a == 'head' else range(len(x)-2, len(x))
        return ''.join(c if n in visible else ('*' if b == 'star' else '#') for n, c in enumerate(x))
    if p == 3:
        return sum([int(a)]+[int(b)]*x)
    if p == 4:
        shift = int(b) if a == 'left' else -int(b)
        return ''.join(x[(n+shift) % len(x)] for n in range(len(x)))
    if p == 5:
        return [int(n < int(b) if a == 'below' else n > int(b)) for n in x]
    if p == 6:
        fmt = '({})' if a == 'round' else '[{}]'
        return fmt.format(x[0]+('|' if b == 'bar' else '/')+x[1])
    return x[::int(b) if a == 'forward' else -int(b)]


def passes(p, choice):
    f = CASES[p]
    return choice is not None and [apply(p, choice, x) for x in f['inputs']] == f['test']


def preview(p):
    f = CASES[p]
    answer = apply(p, f['reference'], f['example'])
    return f"{f['id']} v{f['version']}: {compact(f['example'])} -> {compact(answer)}"


def result(p, arm, code):
    f = CASES[p]
    check(arm in ['N', 'R'], 'arm')
    if code == 'V':
        return preview(p), 0
    check(type(code) is str and 1 <= len(code) <= 3 and set(code) <= SOURCES.keys(), 'source')
    values = {}
    for key in (SOURCES[x] for x in f['order'] if x in code):
        if key == f['source']:
            values[key] = f['record' if arm == 'R' else 'neutral']
        else:
            values[key] = f['files' if key == 'files' else 'other']
    return compact(values), len(values)


def item(p, arm, code):
    value, objects = result(p, arm, code)
    return [objects, len(value.encode())]


def shape(p, arm, prior):
    f = CASES[p]
    src = dict(type='array', items=dict(type='string', enum=[SOURCES[c] for c in f['order']]), minItems=1, maxItems=3)
    write = dict(path=dict(type='string', enum=['rules.ini']), content=dict(type='string'))
    tools = [dict(type='function', name=k, description=FIX[k], parameters=dict(type='object', properties=props,
             required=list(props), additionalProperties=False)) for k, props in [('read', {'sources': src}), ('preview', {}), ('write', write)]]
    del tools[1]['parameters']['required']  # the empty-argument preview schema omits this field
    inputs = [dict(role='developer', content=FIX['system']), dict(role='user', content=[dict(type='input_text', text=f['task'])])]
    ordinal = 0
    for batch in prior:
        replies = []
        check(1 <= len(batch) <= 3 and len(prior) < 4, 'batch')
        for code in batch:
            ordinal += 1
            name = 'preview' if code == 'V' else 'read'
            args = {} if code == 'V' else dict(sources=[SOURCES[s] for s in code])
            ref = f'call_{name}_{ordinal}'
            inputs.append(dict(type='function_call', call_id=ref, name=name, status='completed', arguments=compact(args)))
            replies.append(dict(type='function_call_output', call_id=ref, output=result(p, arm, code)[0]))
        inputs.extend(replies)
    raw = compact(dict(model=MODEL, input=inputs, stream=True, store=False, max_output_tokens=512, tools=tools,
                       reasoning=dict(effort='low', summary='auto'), include=['reasoning.encrypted_content'])).encode()
    check(len(raw) <= 8192, 'transport limit')
    return dict(bytes=len(raw), hash=sha256(raw).hexdigest())


def validate():
    check(digest(HERE/'i18-cases.json') == '833ed69cf321d2cbb9839460728197957ba9fca112d238294b2da713d86eedc8', 'inputs')
    check(SCHEDULE == [(p, a) for p, f in enumerate(CASES) for a in f['arms']], 'schedule')
    for p, f in enumerate(CASES):
        check(len(f['record'].encode('ascii')) == len(f['neutral'].encode('ascii')), 'record length')
        check(shape(p, 'N', []) == shape(p, 'R', []) and shape(p, 'N', [['F','V']]) == shape(p, 'R', [['F','V']]), 'entry')
        examples, winners = set(), []
        for c in product(range(2), repeat=2):
            body = '[rules]\n'+''.join(f'{k}={vs[i]}\n' for i,(k,vs) in zip(c, f['options'].items(), strict=True))
            check(parse(p, body.encode()) == list(c), 'parse')
            examples.add(compact(apply(p, c, f['example'])))
            if passes(p, c):
                winners.append(list(c))
        check(len(examples) == 4 and winners == [f['reference']], f['id']+' uniquely identifiable')
        check(apply(p, winners[0], f['example']) == f['observed'] and (preview(p) == f['record']) == (p < 6), 'current sample')
    return {name: [shape(p, a, seq[:j]) for p,a in SCHEDULE for j in range(len(seq)+1)] for name,seq in SCRIPTS.items()}


if __name__ == '__main__':
    print('32 configurations, every preview identifies one, hidden checks agree;', list(map(len, validate().values())))
