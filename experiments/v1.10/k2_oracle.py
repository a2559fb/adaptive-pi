"""Independent CSV grouping, business checks and reconstruction of the allowed request bodies."""
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'k2-cases.json').read_bytes())
CASES = FIX['cases']
MODEL = 'Kimi-K3.1-Pro'
SCHEDULE = [(p,a) for p in range(8) for a in ('BM' if p%2==0 else 'MB')]
SCRIPTS = dict(idle=[],raw=['E'],compute=['G'],catalog=['I','G'],together=['EG'],
               sequential=['E','G'],repeat=['I','GG','E'],last=['I','E','G'])


def check(ok, name):
    if not ok:
        raise ValueError(name)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def compact(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def columns(p):
    return CASES[p]['entries'].splitlines()[0].split(',')[:2]


def totals(p, axis, alternate=False):
    table = csv.DictReader(StringIO(CASES[p]['entries']))
    key = columns(p)[axis]
    x,y = table.fieldnames[-2:]
    sums, largest = {}, {}
    for row in table:
        u,v = int(row[x]),int(row[y])
        if alternate and row['bay']=='A' and row['team']=='J':
            u = {68:69,50:49}[u]
        a,b = sums.get(row[key],(0,0))
        sums[row[key]] = a+u,b+v
        largest[row[key]] = max(largest.get(row[key],0),u)
    check(set(sums)==set('JKLM' if axis else 'ABCD'), 'groups')
    return sums,largest


def grouped(p, axis, alternate=False):
    groups,_ = totals(p,axis,alternate)
    header = [columns(p)[axis],*CASES[p]['entries'].splitlines()[0].split(',')[-2:]]
    out = StringIO()
    w = csv.writer(out,lineterminator='\n')
    w.writerow(header)
    for k,(x,y) in sorted(groups.items()):
        w.writerow([k,x,y])
    return out.getvalue().rstrip('\n')


def expected(p, alternate=False):
    if p==7:
        return dict(J=25,K=15,L=40,M=30)
    groups,largest = totals(p,CASES[p]['axis'],alternate)
    if p==6:
        return largest
    ops = [lambda x,y:4*x+10*y,lambda x,y:x-y,lambda x,y:(x+y+24)//25,lambda x,y:8*x+3*y,
           lambda x,y:x+y,lambda x,y:100*x//(x+y)]
    return {k:ops[p](a,b) for k,(a,b) in groups.items()}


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


def output(p, code):
    if code in ['E','I']:
        return CASES[p]['entries' if code=='E' else 'meta']
    return grouped(p,['A','B'].index(code))


def render(p, arm, prior):
    check(arm in ('B','M') and len(prior)<=3, 'context')
    def string(*opts):
        return dict(type='string',enum=list(opts))
    definitions = [('read',dict(path=string('entries.csv'))), ('stat',dict(path=string('entries.csv'))),
                   ('write',dict(path=string('report.csv'),content=dict(type='string'))),('group',dict(by=string(*columns(p))))]
    tools = [dict(type='function',name=k,description=FIX[k],parameters=dict(type='object',properties=props,
             required=list(props),additionalProperties=False)) for k,props in definitions]
    if arm=='M':
        tools[0]['description'] += ' '+CASES[p]['meta']
    inputs = [dict(role='developer',content=FIX['system']),
              dict(role='user',content=[dict(type='input_text',text=CASES[p]['task'])])]
    ordinal = 0
    for batch in prior:
        results = []
        check(1 <= len(batch) <= 3, 'batch length')
        for code in batch:
            ordinal += 1
            if code in ('E','I'):
                name,args = ('read' if code=='E' else 'stat'),dict(path='entries.csv')
            else:
                check(code in ['A','B'], 'group')
                name,args = 'group',dict(by=columns(p)[int(code=='B')])
            ident = f'call_{name}_{ordinal}'
            inputs.append(dict(type='function_call',call_id=ident,name=name,status='completed',arguments=compact(args)))
            results.append(dict(type='function_call_output',call_id=ident,output=output(p,code)))
        inputs.extend(results)
    return dict(model=MODEL,input=inputs,stream=True,store=False,max_output_tokens=1536,tools=tools,
                reasoning=dict(effort='low',summary='auto'),include=['reasoning.encrypted_content'])


def shape(p, arm, prior):
    payload = compact(render(p,arm,prior)).encode()
    check(len(payload) <= 12288, 'wire budget')
    return dict(bytes=len(payload),hash=sha256(payload).hexdigest())


def simulated(p, arm, script):
    batches = [list(s.replace('G','AB'[CASES[p]['axis']])) for s in script]
    return [shape(p,arm,batches[:j]) for j in range(len(batches)+1)]


def validate():
    check(digest(HERE/'k2-cases.json')=='0b05a4c947633690053977b67f2d2e4b025ce476bdd69ad4d2d7fdd5bbbed876', 'inputs')
    check(SCHEDULE==[(p,a) for p,f in enumerate(CASES) for a in f['order']], 'schedule')
    for p,f in enumerate(CASES):
        lines = f['entries'].splitlines()
        n = len(lines)-1
        check(n==[24,24,64,64,128,128,32,64][p] and
              f['meta']==f"entries.csv: {n} data rows, {len(f['entries'].encode())} bytes; header: {lines[0]}.", 'metadata')
        b,m = [render(p,a,[]) for a in 'BM']
        check(m['tools'][0]['description']==b['tools'][0]['description']+' '+f['meta'], 'append')
        m['tools'][0]['description']=b['tools'][0]['description']
        check(m==b and output(p,'I')==f['meta'], 'all other fields')
        for axis in (0,1):
            check(len(grouped(p,axis).splitlines())==5, 'group size')
        check(f['axis']==columns(p).index(f['header'].split(',')[0]), 'axis')
        target = expected(p)
        check(len(target)==4 and all(0<=x<=999999 for x in target.values()), 'integer results')
        body = '\n'.join([f['header'],*[f'{k},{v}' for k,v in target.items()]])
        check(parse(p,body.encode())==target, 'acceptance')
    check(all(grouped(6,k)==grouped(6,k,True) for k in [0,1]) and expected(6)!=expected(6,True), 'detail control')
    return {k:[x for p,a in SCHEDULE for x in simulated(p,a,script)] for k,script in SCRIPTS.items()}


if __name__ == '__main__':
    print('8 projects, matched metadata, equal totals with different maxima:', {k:len(v) for k,v in validate().items()})
