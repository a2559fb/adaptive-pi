"""Reconstruct the authorized catalog, file projections and complete Responses bodies independently."""
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import re

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k7_history import FIX, SAVED, verify

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES = FIX['cases']
OLD = json.loads(SAVED.read_bytes())
MODEL = 'Kimi-K3.1-Pro'
SCHEDULE = [(p,a) for p in range(8) for a in ('PF' if p%2==0 else 'FP')]
SCRIPTS = dict(idle=[], patch=['E1'], current=['E0'], compute=['G'], catalog=['L','E1'],
               stat=['I','G'], allRead=['all'], allJobs=['jobs'], repeat=['G','G','G'], together=['mix','G'])
CODES = {'P': {'L', 'E0','I0','A0','B0','E1','I1'}}
CODES['F'] = CODES['P'] | {'E2','I2','A2','B2'}


def check(ok, name):
    if not ok:
        raise ValueError(name)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def compact(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def files(p, arm='F'):
    source = OLD[p]
    inputs = [CASES[p]['current'], dict(name=source['name'],csv=source['patch'])]
    if arm=='F':
        inputs.append(dict(name=CASES[p]['previous']['name'],csv=source['csv']))
    return inputs


def columns(p):
    return files(p)[0]['csv'].splitlines()[0].split(',')[:2]


def info(p, i):
    f = files(p)[i]
    b = f['csv'].encode()
    if i==1:
        return f"{f['name']}: {len(b)} bytes."
    header,*lines = b.splitlines()
    return f"{f['name']}: {len(lines)} data rows, {len(b)} bytes; header: {header.decode()}."


def listing(p, arm):
    return '\n'.join(info(p,i) for i in range(len(files(p,arm))))


def totals(p, i, axis, alternate=False):
    table = csv.DictReader(StringIO(files(p)[i]['csv']))
    key = columns(p)[axis]
    x,y = table.fieldnames[-2:]
    sums, largest = {}, {}
    for row in table:
        u,v = int(row[x]),int(row[y])
        if alternate and row['bridge']=='A' and row['shift']=='J' and u in (95,44):
            u = {95:96,44:43}[u]
        a,b = sums.get(row[key],(0,0))
        sums[row[key]] = a+u,b+v
        largest[row[key]] = max(largest.get(row[key],0),u)
    check(set(sums)==set('JKLM' if axis else 'ABCD'), 'groups')
    return sums,largest


def grouped(p, i, axis, alternate=False):
    groups,_ = totals(p,i,axis,alternate)
    header = [columns(p)[axis],*files(p)[i]['csv'].splitlines()[0].split(',')[-2:]]
    out = StringIO()
    w = csv.writer(out,lineterminator='\n')
    w.writerow(header)
    for k,(x,y) in sorted(groups.items()):
        w.writerow([k,x,y])
    return out.getvalue().rstrip('\n')


def axis(p):
    return columns(p).index(CASES[p]['header'].split(',')[0])


def expected(p, alternate=False):
    if p==7:
        return dict(J=43,K=28,L=54,M=37)
    if p==6:
        return {k:x-y for k,(x,y) in totals(p,0,axis(p))[0].items()}
    groups, largest = totals(p,2,axis(p),alternate)
    if p==5:
        return largest
    if p<4:
        current,_ = totals(p,0,axis(p))
        groups = {k:tuple(x+y for x,y in zip(groups[k],current[k])) for k in groups}
    op = [lambda x,y:x+y, lambda x,y:5*x+2*y, lambda x,y:x-y, lambda x,y:(x+2*y+29)//30, lambda x,y:x+y][p]
    return {k:op(x,y) for k,(x,y) in groups.items()}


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
    check(code in CODES[arm], 'operation')
    if code=='L':
        return listing(p,arm)
    i = int(code[1])
    if code[0]=='I':
        return info(p,i)
    if code[0]=='E':
        return files(p)[i]['csv']
    return grouped(p,i,'AB'.index(code[0]))


def render(p, arm, prior):
    check(arm in ('P','F') and len(prior)<=3, 'context')
    def string(*opts):
        return dict(type='string',enum=list(opts))
    paths = string(*(f['name'] for f in files(p,arm)))
    definitions = [('read',dict(path=paths)), ('stat',dict(path=string(*paths['enum']))), ('ls',dict(path=string('.'))),
                   ('write',dict(path=string('report.csv'),content=dict(type='string'))),
                   ('group',dict(path=string(*(f['name'] for f in files(p,arm) if f['name'].endswith('.csv'))),by=string(*columns(p))))]
    tools = [dict(type='function',name=k,description=FIX[k],parameters=dict(type='object',properties=props,
             required=list(props),additionalProperties=False)) for k,props in definitions]
    inputs = [dict(role='developer',content=FIX['system']),
              dict(role='user',content=[dict(type='input_text',text=CASES[p]['task'])])]
    ordinal = 0
    for batch in prior:
        results = []
        check(1 <= len(batch) <= 8, 'batch length')
        for code in batch:
            check(code in CODES[arm], 'action code')
            ordinal += 1
            name = dict(E='read',I='stat',L='ls',A='group',B='group')[code[0]]
            args = dict(path='.' if code=='L' else files(p)[int(code[1])]['name'])
            if name=='group':
                args['by'] = columns(p)['AB'.index(code[0])]
            ident = f'call_{name}_{ordinal}'
            inputs.append(dict(type='function_call',call_id=ident,name=name,status='completed',arguments=compact(args)))
            results.append(dict(type='function_call_output',call_id=ident,output=output(p,arm,code)))
        inputs.extend(results)
    return dict(model=MODEL,input=inputs,stream=True,store=False,max_output_tokens=1536,tools=tools,
                reasoning=dict(effort='low',summary='auto'),include=['reasoning.encrypted_content'])


def shape(p, arm, prior):
    payload = compact(render(p,arm,prior)).encode()
    check(len(payload) <= 16384, 'wire budget')
    return dict(bytes=len(payload),hash=sha256(payload).hexdigest())


def batch(p, arm, s):
    last = '2' if arm=='F' else '0'
    group = 'AB'[axis(p)]+last
    if s=='all':
        return ['E'+str(j) for j in range(len(files(p,arm)))]
    if s=='jobs':
        return [k+i for i in ('02' if arm=='F' else '0') for k in 'AB']
    return {'G':[group],'I':['I'+last],'mix':['E1',group]}.get(s,[s])


def simulated(p, arm, script):
    batches = [batch(p,arm,s) for s in script]
    return [shape(p,arm,batches[:j]) for j in range(len(batches)+1)]


def validate():
    check(digest(SAVED)=='37eb17fde55f7a3ec328d312e475b2b0ece8c4988c1cac49ad9e6fc6a164d647' and verify()==OLD, 'prior work')
    check(SCHEDULE==[(p,a) for p,f in enumerate(CASES) for a in f['order']], 'schedule')
    for p,f in enumerate(CASES):
        a,b = [render(p,arm,[]) for arm in 'PF']
        for t in b['tools']:
            if t['name'] in ('read','stat','group'):
                check(t['parameters']['properties']['path']['enum'].pop()==f['previous']['name'],'new path')
        check(a==b and 0<shape(p,'F',[])['bytes']-shape(p,'P',[])['bytes']<=1024,'mount only')
        for i in [0,2]:
            source = files(p)[i]
            check(source['csv'].split(',')[:2]==columns(p) and source['csv'].count('\n')==(
                16 if not i else [16,24,48,64,48,24,32,32][p]), 'rows')
            for by in [0,1]:
                check(len(grouped(p,i,by).splitlines())==5, 'group')
        target = expected(p)
        body = '\n'.join([f['header'],*[f'{k},{v}' for k,v in target.items()]])
        check(parse(p,body.encode())==target and len(target)==4, 'acceptance')
    check(all(grouped(5,2,k)==grouped(5,2,k,True) for k in [0,1]) and expected(5)!=expected(5,True), 'detail control')
    return {k:[x for p,a in SCHEDULE for x in simulated(p,a,script)] for k,script in SCRIPTS.items()}


if __name__ == '__main__':
    print('8 prior patches, 16 new starts:', {k:len(v) for k,v in validate().items()})
