"""Offline only: independently render the permitted input, parse artifacts, execute hidden specifications."""
from configparser import ConfigParser
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sqlite3

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'i17-cases.json').read_bytes())
CASES = FIX['cases']
MODEL = 'Kimi-K3.1-Pro'
SOURCES = {'F': 'files', 'H': 'history', 'O': 'outputs'}
VERSIONS = ('N', 'X', 'Y')


def check(condition, why):
    if not condition:
        raise ValueError(why)


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def result(p, arm, call):
    f = CASES[p]
    check(arm in (*VERSIONS, 'P') and type(call) is str and 1 <= len(call) <= 3 and set(call) <= SOURCES.keys(), 'source scope')
    selection = {}
    for code in f['order']:
        if code not in call:
            continue
        key = SOURCES[code]
        if key == f['source']:
            check(arm != 'P', 'prefix cannot access variable record')
            selection[key] = f['versions'][VERSIONS.index(arm)]
        else:
            selection[key] = f['files' if code == 'F' else 'other']
    return selection


def mount(p, arm, calls):
    return [[len(r), len(compact(r).encode())] for r in (result(p, arm, call) for call in calls)]


def shape(p, arm, prior):
    f = CASES[p]
    src = dict(type='array', items=dict(type='string', enum=[SOURCES[c] for c in f['order']]), minItems=1, maxItems=3)
    write = dict(path=dict(type='string', enum=['rules.ini']), content=dict(type='string'))
    tools = [dict(type='function', name=k, description=FIX[k], parameters=dict(type='object', properties=props,
             required=list(props), additionalProperties=False)) for k, props in [('read', {'sources': src}), ('write', write)]]
    inputs = [dict(role='developer', content=FIX['system']), dict(role='user', content=[dict(type='input_text', text=f['task'])])]
    ordinal = 0
    for calls in prior:
        replies = []
        check(1 <= len(calls) <= 3 and len(prior) < 4, 'batch')
        for call in calls:
            ordinal += 1
            ref = f'call_read_{ordinal}'
            inputs.append(dict(type='function_call', call_id=ref, name='read', status='completed',
                               arguments=compact(dict(sources=[SOURCES[s] for s in call]))))
            replies.append(dict(type='function_call_output', call_id=ref, output=compact(result(p, arm, call))))
        inputs.extend(replies)
    raw = compact(dict(model=MODEL, input=inputs, stream=True, store=False, max_output_tokens=512, tools=tools,
                       reasoning=dict(effort='low', summary='auto'), include=['reasoning.encrypted_content'])).encode()
    check(len(raw) <= 8192, 'transport limit')
    return dict(bytes=len(raw), hash=sha256(raw).hexdigest())


def dry():
    shapes = {}
    for mode in ['early', 'late', 'independent', 'last']:
        frames = []
        for p, case in enumerate(CASES):
            prefix = []
            if mode in ('late', 'last'):
                prefix.append(['F'])
            if mode == 'last':
                prefix.append(['FF'])
            frames.extend(shape(p, 'P', prefix[:i]) for i in range(len(prefix)+1))
            if mode != 'independent':
                code = 'H' if case['source'] == 'history' else 'O'
                calls = ['F', 'HO'] if mode == 'early' else [code]
                frames.extend(shape(p, arm, prefix+[calls]) for arm in case['branches'])
        shapes[mode] = frames
    check(list(map(len, shapes.values())) == [24, 30, 6, 36], 'dry schedule')
    return shapes


def parse(p, body):
    check(len(body) <= 512 and all(32 <= v <= 126 or v in (9, 10) for v in body.replace(b'\r\n', b'\n')), 'bytes')
    parser = ConfigParser(delimiters=('=',), interpolation=None, comment_prefixes=())
    parser.optionxform = str
    # The small file language ignores leading horizontal whitespace, never continuations.
    lines = [s.strip() for s in body.decode('ascii').splitlines() if s.strip()]
    opts = CASES[p]['options']
    check(len(lines) == 3 and lines[0] == '[rules]' and all(s.count('=') == 1 for s in lines[1:]), 'syntax')
    parser.read_string('\n'.join(lines))
    check(parser.sections() == ['rules'] and set(parser['rules']) == opts.keys(), 'fields')
    v = [vs.index(parser['rules'][key]) for key, vs in opts.items()]
    return v


def execute(p, choice):
    check(len(choice) == 2 and all(type(c) is int and c in (0, 1) for c in choice), 'configuration')
    a, b = (vs[k] for vs, k in zip(CASES[p]['options'].values(), choice, strict=True))
    if p == 0:
        return ['P'+str(n+int(b)).zfill(int(a)) for n in (0, 9, 100)]
    if p == 1:
        # The query text is wholly selected from two fixed pairs of SQL keywords.
        db = sqlite3.connect(':memory:')
        try:
            db.execute('CREATE TABLE board (id INTEGER PRIMARY KEY, score INTEGER)')
            db.executemany('INSERT INTO board VALUES (?,?)', [(7, 30), (1, 55), (3, 8), (9, 30), (6, 8)])
            order = 'score '+('DESC' if a == 'high' else 'ASC')+', id '+('DESC' if b == 'late' else 'ASC')
            return [r[0] for r in db.execute('SELECT id FROM board ORDER BY '+order)]
        finally:
            db.close()
    if p == 2:
        seats = []
        for row in range(3):
            for column in range(4):
                c = column if b == 'left' else 3-column
                seats.append(1+(row*4+c if a == 'row' else c*3+row))
        return seats
    if p == 3:
        return list(range(int(a), 21, int(b)))
    if p == 4:
        return [a+('-' if b == 'dash' else '.')+suffix for suffix in ['05', '81']]
    return [(n-1)//int(a)+1+int(b) for n in (1, 8, 9, 23)]


def validate():
    check(digest(HERE/'i17-cases.json') == 'da7b4ccb778c6f30f8dbaa4bc3bb3aa7b25a5a876d7aaa3696572319c8225741', 'inputs')
    check([c['branches'] for c in CASES] == ['NXY', 'XYN', 'YNX', 'NYX', 'YXN', 'XNY'], 'orders')
    for p, f in enumerate(CASES):
        check(len({len(s.encode('ascii')) for s in f['versions']}) == 1, 'length')
        check(len({shape(p, a, [])['hash'] for a in VERSIONS}) == 1, 'same entry')
        check(len({shape(p, a, [['F']])['hash'] for a in VERSIONS}) == 1, 'same files')
        matches = [[], []]
        for choices in product([0, 1], repeat=2):
            cfg = '[rules]\n'+''.join(f'{k}={vs[i]}\n' for i, (k, vs) in zip(choices, f['options'].items(), strict=True))
            check(parse(p, cfg.encode()) == list(choices), 'round trip')
            for j, expected in enumerate(f['test']):
                if execute(p, choices) == expected:
                    matches[j].append(choices)
        check(all(len(m) == 1 for m in matches) and (matches[0] != matches[1]) == (p < 4), 'hidden acceptance')
    return dry()


if __name__ == '__main__':
    print('24 artifacts; exactly one pass in each of 12 columns; preflight counts:', list(map(len, validate().values())))
