"""Reconstruct the authorized catalog, file projections and complete Responses bodies independently."""
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIX = json.loads((HERE/'k3-cases.json').read_bytes())
CASES = FIX['cases']
MODEL = 'Kimi-K3.1-Pro'
SCHEDULE = [(p,a) for p in range(8) for a in ('DM' if p%2==0 else 'MD')]
SCRIPTS = dict(idle=[], raw=['E'], compute=['G'], catalog=['L','G'], stat=['I','G'], detail=['L','E'],
               allRead=['E*'], allJobs=['G*'], repeat=['L','GG','E'], together=['EG','G'])
CODES = {'L'} | {k+str(i) for k in 'EIAB' for i in range(8)}


def check(ok, name):
    if not ok:
        raise ValueError(name)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def compact(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def files(p):
    return CASES[p]['files']


def columns(p):
    return files(p)[0]['csv'].splitlines()[0].split(',')[:2]


def info(p, i):
    f = files(p)[i]
    b = f['csv'].encode()
    header,*lines = b.splitlines()
    return f"{f['name']}: {len(lines)} data rows, {len(b)} bytes; header: {header.decode()}."


def listing(p):
    return '\n'.join(info(p,i) for i in range(8))


def totals(p, i, axis, alternate=False):
    table = csv.DictReader(StringIO(files(p)[i]['csv']))
    key = columns(p)[axis]
    x,y = table.fieldnames[-2:]
    sums, largest = {}, {}
    for row in table:
        u,v = int(row[x]),int(row[y])
        if alternate and row['hub']=='A' and row['team']=='J':
            u = {96:97,52:51}[u]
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
        return dict(J=31,K=24,L=52,M=18)
    first,*other = CASES[p]['wanted']
    groups,largest = totals(p,first,axis(p),alternate)
    if p==6:
        return largest
    if other:
        second,_ = totals(p,other[0],axis(p))
        sign = 1 if p==4 else -1
        return {k:sum(second[k])+sign*sum(groups[k]) for k in groups}
    op = [lambda x,y:6*x+9*y,lambda x,y:(x+y+19)//20,lambda x,y:7*x+3*y,lambda x,y:12*x+y][p]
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


def output(p, code):
    check(code in CODES, 'operation')
    if code=='L':
        return listing(p)
    i = int(code[1])
    if code[0]=='I':
        return info(p,i)
    if code[0]=='E':
        return files(p)[i]['csv']
    return grouped(p,i,'AB'.index(code[0]))


def render(p, arm, prior):
    check(arm in ('D','M') and len(prior)<=3, 'context')
    def string(*opts):
        return dict(type='string',enum=list(opts))
    paths = string(*(f['name'] for f in files(p)))
    definitions = [('read',dict(path=paths)), ('stat',dict(path=paths)), ('ls',dict(path=string('.'))),
                   ('write',dict(path=string('report.csv'),content=dict(type='string'))),
                   ('group',dict(path=paths,by=string(*columns(p))))]
    tools = [dict(type='function',name=k,description=FIX[k],parameters=dict(type='object',properties=props,
             required=list(props),additionalProperties=False)) for k,props in definitions]
    if arm=='M':
        tools[0]['description'] += ' '+listing(p)
    inputs = [dict(role='developer',content=FIX['system']),
              dict(role='user',content=[dict(type='input_text',text=CASES[p]['task'])])]
    ordinal = 0
    for batch in prior:
        results = []
        check(1 <= len(batch) <= 8, 'batch length')
        for code in batch:
            check(code in CODES, 'action code')
            ordinal += 1
            name = dict(E='read',I='stat',L='ls',A='group',B='group')[code[0]]
            args = dict(path='.' if code=='L' else files(p)[int(code[1])]['name'])
            if name=='group':
                args['by'] = columns(p)['AB'.index(code[0])]
            ident = f'call_{name}_{ordinal}'
            inputs.append(dict(type='function_call',call_id=ident,name=name,status='completed',arguments=compact(args)))
            results.append(dict(type='function_call_output',call_id=ident,output=output(p,code)))
        inputs.extend(results)
    return dict(model=MODEL,input=inputs,stream=True,store=False,max_output_tokens=1536,tools=tools,
                reasoning=dict(effort='low',summary='auto'),include=['reasoning.encrypted_content'])


def shape(p, arm, prior):
    payload = compact(render(p,arm,prior)).encode()
    check(len(payload) <= 16384, 'wire budget')
    return dict(bytes=len(payload),hash=sha256(payload).hexdigest())


def batch(p, s):
    if s=='L':
        return ['L']
    indices = range(8) if s.endswith('*') else CASES[p]['wanted'] or [0]
    return [k+str(i) for k in s.rstrip('*').replace('G','AB'[axis(p)]) for i in indices]


def simulated(p, arm, script):
    batches = [batch(p,s) for s in script]
    return [shape(p,arm,batches[:j]) for j in range(len(batches)+1)]


def validate():
    check(digest(HERE/'k3-cases.json')=='b2d5df17d49d2326bf2ae22f8bad9504f3227b506da4a860aad1095818eee264','inputs')
    check(SCHEDULE==[(p,a) for p,f in enumerate(CASES) for a in f['order']], 'schedule')
    check([f['wanted'] for f in CASES]==[[4],[6],[1],[5],[2,4],[4,6],[2],[]], 'sources')
    for p,f in enumerate(CASES):
        names = [x['name'] for x in files(p)]
        check(names==sorted(set(names)) and len(names)==8 and all(re.fullmatch('[a-z0-9-]+[.]csv',k) for k in names), 'paths')
        check(sum(x['csv'].count('\n') for x in files(p))==320,'rows')
        for i,x in enumerate(files(p)):
            check(x['csv'].split(',')[:2]==columns(p) and not x['csv'].endswith('\n'), 'axes')
            for by in (0,1):
                check(len(grouped(p,i,by).splitlines())==5, 'group size')
        d,m = [render(p,a,[]) for a in 'DM']
        check(m['tools'][0]['description']==d['tools'][0]['description']+' '+output(p,'L'),'append')
        m['tools'][0]['description']=d['tools'][0]['description']
        check(m==d and 0<shape(p,'M',[])['bytes']-shape(p,'D',[])['bytes']<=1024,'metadata only')
        target = expected(p)
        check(len(target)==4 and all(0<=x<=999999 for x in target.values()), 'integer results')
        body = '\n'.join([f['header'],*[f'{k},{v}' for k,v in target.items()]])
        check(parse(p,body.encode())==target, 'acceptance')
    check(all(grouped(6,2,k)==grouped(6,2,k,True) for k in [0,1]) and expected(6)!=expected(6,True), 'detail control')
    return {k:[x for p,a in SCHEDULE for x in simulated(p,a,script)] for k,script in SCRIPTS.items()}


if __name__ == '__main__':
    print('8 projects, 64 files, matched directory and two group axes:', {k:len(v) for k,v in validate().items()})
