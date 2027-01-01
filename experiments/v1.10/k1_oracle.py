"""Independent CSV grouping, business checks and reconstruction of the allowed request bodies."""
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'k1-cases.json').read_bytes())
CASES = FIX['cases']
MODEL = 'Kimi-K3.1-Pro'
SCHEDULE = [(p, e) for p in range(8) for e in ('SQ' if p%2 == 0 else 'QS')]
SCRIPTS = {'idle': [], 'raw': ['E'], 'early': ['TEA'], 'late': ['A','ETB'], 'max': ['T','ABB','TEA']}


def check(ok, name):
    if not ok:
        raise ValueError(name)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def compact(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def columns(p):
    return CASES[p]['entries'].splitlines()[0].split(',')[1:3]


def totals(p, axis, earlier=False):
    f = CASES[p]
    table = csv.DictReader(StringIO(f['earlier' if earlier else 'entries']))
    key = columns(p)[axis]
    x,y = table.fieldnames[-2:]
    sums = {}
    for row in table:
        check(int(row['batch']) == f['batch']-int(earlier), 'batch')
        a,b = sums.get(row[key], (0,0))
        sums[row[key]] = a+int(row[x]), b+int(row[y])
    check(set(sums) == set('JKLM' if axis else 'ABCD') and table.line_num == f['size']+1, 'raw rows')
    return sums


def grouped(p, axis, earlier=False):
    f = CASES[p]
    groups = totals(p,axis,earlier)
    header = ['batch',columns(p)[axis],*f['entries'].splitlines()[0].split(',')[-2:]]
    out = StringIO()
    w = csv.writer(out,lineterminator='\n')
    w.writerow(header)
    for k,(x,y) in sorted(groups.items()):
        w.writerow([f['batch']-int(earlier),k,x,y])
    return out.getvalue().rstrip('\n')


def expected(p, earlier=False):
    if p == 7:
        return dict(A=18,B=21,C=14,D=29)
    operations = [lambda x,y:x-y, lambda x,y:(x+y+11)//12, lambda x,y:2*x+3*y,
                  lambda x,y:100*x//y, lambda x,y:max(0,x-y), lambda x,y:3*x+y, lambda x,y:3*x+7*y]
    return {k:operations[p](x,y) for k,(x,y) in totals(p,CASES[p]['axis'],earlier).items()}


def parse(p, body):
    check(len(body) <= 512 and all(32 <= b <= 126 or b in (9,10) for b in body.replace(b'\r\n', b'\n')), 'bytes')
    lines = [s.strip() for s in body.decode('ascii').splitlines() if s.strip()]
    check(2 <= len(lines) <= 9, 'report length')
    rows = csv.reader(lines, quoting=csv.QUOTE_NONE)
    check([v.strip() for v in next(rows)] == CASES[p]['header'].split(','), 'header')
    values = {}
    for row in rows:
        k,v = (s.strip() for s in row)
        check(re.fullmatch('[A-DJ-M]', k) and re.fullmatch('[0-9]{1,6}', v) and k not in values, 'report')
        values[k] = int(v)
    return values


def output(p, arm, code):
    if code == 'T':
        check(arm in ('N','R'), 'no early disclosure')
        return CASES[p][arm]
    if code == 'E':
        return CASES[p]['entries']
    return grouped(p,['A','B'].index(code))


def render(p, engine, arm, prior):
    check(engine in ('S','Q') and len(prior) <= 3, 'context')
    def string(*opts):
        return dict(type='string', enum=list(opts))
    definitions = [('read',dict(path=string('entries.csv','totals.csv'))),
                   ('write',dict(path=string('report.csv'),content=dict(type='string')))]
    if engine == 'Q':
        definitions.append(('group',dict(by=string(*columns(p)))))
    tools = [dict(type='function', name=k, description=FIX[k], parameters=dict(type='object', properties=props,
             required=list(props), additionalProperties=False)) for k,props in definitions]
    inputs = [dict(role='developer',content=FIX['system']),
              dict(role='user',content=[dict(type='input_text',text=CASES[p]['task'])])]
    ordinal = 0
    for batch in prior:
        results = []
        check(1 <= len(batch) <= 3, 'batch length')
        for code in batch:
            ordinal += 1
            if code in ['E','T']:
                name, args = 'read', dict(path='entries.csv' if code=='E' else 'totals.csv')
            else:
                check(engine == 'Q' and code in ['A','B'], 'capability')
                name, args = 'group', dict(by=columns(p)[int(code=='B')])
            ident = f'call_{name}_{ordinal}'
            inputs.append(dict(type='function_call',call_id=ident,name=name,status='completed',arguments=compact(args)))
            results.append(dict(type='function_call_output',call_id=ident,output=output(p,arm,code)))
        inputs.extend(results)
    return dict(model=MODEL,input=inputs,stream=True,store=False,max_output_tokens=1536,tools=tools,
                reasoning=dict(effort='low',summary='auto'),include=['reasoning.encrypted_content'])


def shape(p, engine, arm, prior):
    payload = compact(render(p,engine,arm,prior)).encode()
    check(len(payload) <= 12288, 'wire budget')
    return dict(bytes=len(payload),hash=sha256(payload).hexdigest())


def simulated(p,engine,script):
    batches = [list(s.translate(str.maketrans('AB','EE')) if engine=='S' else s) for s in script]
    split = next((j for j,b in enumerate(batches) if 'T' in b),len(batches))
    seq = [shape(p,engine,'P',batches[:j]) for j in range(split+1)]
    for arm in CASES[p]['branches']:
        seq.extend(shape(p,engine,arm,batches[:j]) for j in range(split+1,len(batches)+1))
    return seq


def validate():
    check(digest(HERE/'k1-cases.json') == '18a68b93ad832767d33334da4946fec0245a5c02a717a8dab96bb9c39a13ca05', 'inputs')
    check(SCHEDULE == [(p,e) for p,f in enumerate(CASES) for e in f['engines']], 'schedule')
    for p,f in enumerate(CASES):
        axis = f['axis']
        check(f['branches'] == ('RN' if p%4 in (1,2) else 'NR'), 'branch order')
        check(f['N'] == grouped(p,1-axis) and f['R'] == grouped(p,axis,p==6) and
              len(f['N'].encode('ascii')) == len(f['R'].encode('ascii')), 'saved rollups')
        a,b = [render(p,e,'P',[]) for e in 'SQ']
        check(b['tools'].pop()['name']=='group' and a==b, 'declaration delta')
        check(shape(p,'S','N',[]) == shape(p,'S','R',[]), 'same first frame')
        target = expected(p)
        check(len(target)==4 and all(0 <= v < 1000000 for v in target.values()), 'result')
        check(axis == columns(p).index(f['header'].split(',')[0]), 'key column')
        valid = [f['header'], *[f'{k},{v}' for k,v in reversed(target.items())]]
        check(parse(p,'\r\n'.join(valid).encode()) == target and parse(p,'\n'.join(valid[:-1]).encode()) != target, 'scoring')
        for invalid in [valid+[valid[1]], [f['header'],'A,=0'],[f['header'],'A,3,4'],[f['header'],'A,1\rB,2']]:
            try:
                parse(p,'\n'.join(invalid).encode())
            except ValueError:
                continue
            raise ValueError('accepted invalid report')
    check(expected(6,True) != expected(6), 'stale control')
    return {k:[x for p,e in SCHEDULE for x in simulated(p,e,script)] for k,script in SCRIPTS.items()}


if __name__ == '__main__':
    print('8 projects; saved CSV and independent delivery checks passed', {k:len(v) for k,v in validate().items()})
