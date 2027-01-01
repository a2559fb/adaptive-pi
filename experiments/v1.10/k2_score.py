"""Measure bytes of actual raw outputs and all their JSON replays separately."""
from collections import Counter
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k2_oracle import CASES, SCHEDULE, check, compact, expected, output, shape
from k2_ledger import charges


def measure(row):
    p,arm = row['p'],row['arm']
    f,frames = CASES[p],row['frames']
    result,values = row['outcome'],row['values']
    check(1<=len(frames)<=4 and type(row['ms']) is int and 0<=row['ms']<=240000, 'path')
    check(result in ['written','length','exhausted','format','multiple','noWrite','characters'], 'result')
    check((result=='written')==(values is not None), 'file required')
    if values is not None:
        check(0<row['fileBytes']<=512 and type(values) is dict and 1<=len(values)<=8 and all(
              re.fullmatch('[A-DJ-M]',k) and type(v) is int and 0<=v<=999999 for k,v in values.items()), 'values')
    else:
        check(not row['fileBytes'], 'unexpected file')
    raw_encoded = len(compact(f['entries']).encode())-2
    c = Counter(dict(ms=row['ms'],rawReads=0,rawBytes=0,rawWireBytes=0,stats=0,statBytes=0,jobs=0,jobBytes=0,
                     afterRaw=0,withRaw=0,beforeRaw=0,inputRows=0,askedReads=0,askedStats=0,askedJobs=0,
                     reasoning=0,missingReasoning=0,missingCacheWrite=0,knownCacheWrite=0))
    prior = []
    for j,fr in enumerate(frames):
        check(type(fr['ms']) is int and 0<=fr['ms']<=75001 and fr['bytes']==shape(p,arm,prior)['bytes'], 'frame')
        c.update(charges(fr['usage']))
        _,_,_,w,_,r = fr['usage']
        batch = fr['batch']
        check(isinstance(batch,list) and len(batch)<=3 and set(batch)<=set('EIAB'), 'calls')
        c.update(dict(requests=1,bodyBytes=fr['bytes'],reasoning=r or 0,missingReasoning=int(r is None),
                      knownCacheWrite=w or 0,missingCacheWrite=int(w is None),rawWireBytes=c['rawReads']*raw_encoded,
                      askedReads=batch.count('E'),askedStats=batch.count('I'),askedJobs=batch.count('A')+batch.count('B')))
        if j==len(frames)-1:
            if result=='exhausted':
                check(j==3 and batch, 'turn cap')
            else:
                check(len(batch)<={'length':0,'noWrite':0,'multiple':1}.get(result,2), 'terminal queries')
            break
        check(batch,'missing actions')
        route = 'afterRaw' if c['rawReads'] else 'withRaw' if 'E' in batch else 'beforeRaw'
        for code in batch:
            size = len(output(p,code).encode())
            if code=='E':
                c.update(dict(rawReads=1,rawBytes=size))
            elif code=='I':
                c.update(dict(stats=1,statBytes=size))
            else:
                c.update(dict(jobs=1,inputRows=len(f['entries'].splitlines())-1,jobBytes=size))
                c[route] += 1
        prior.append(batch)
    times = row['jobMicros']
    check(len(times)==c['jobs'] and all(type(t) is int and t>=0 for t in times) and
          sum(times)<=(row['ms']+1)*1000 and sum(fr['ms'] for fr in frames)<=row['ms'], 'timing')
    passed = values==expected(p)
    c.update(dict(passed=int(passed),rework=int(not passed),noRawPassed=int(passed and not c['rawReads']),jobMicros=sum(times)))
    return dict(c)


def pair(costs, indices):
    out = {}
    for arm in 'BM':
        c = Counter()
        for p in indices:
            c.update(costs[p,arm])
        out[arm] = dict(c)
    return out


def summarize(rows, elapsed):
    check([(r['p'],r['arm']) for r in rows]==SCHEDULE, 'planned cells')
    costs,initial = {},{}
    spent = attempts = 0
    for row in rows:
        for fr in row['frames']:
            check(spent+276480<=3600000 and attempts<64, 'reservation')
            spent += charges(fr['usage'])['usdE7']
            attempts += 1
        key = row['p'],row['arm']
        costs[key] = measure(row)
        first = row['frames'][0]
        initial[key] = first['bytes'],first['usage'][0]
    columns = pair(costs,range(8))
    b,m = columns['B'],columns['M']
    check(b['usdE7']+m['usdE7']==spent and b['requests']+m['requests']==attempts, 'physical counts')
    check(type(elapsed) is int and b['ms']+m['ms']<=elapsed<=900000, 'elapsed')
    delta, wins, losses, less, more, omit = [],[],[],[],[],[]
    for p in range(8):
        left,right = costs[p,'B'],costs[p,'M']
        delta.append([y-x for x,y in zip(initial[p,'B'],initial[p,'M'],strict=True)])
        if left['passed']!=right['passed']:
            (wins if right['passed'] else losses).append(p)
        if left['passed'] and right['passed'] and left['rawWireBytes']!=right['rawWireBytes']:
            (less if right['rawWireBytes']<left['rawWireBytes'] else more).append(p)
        rest = pair(costs,[j for j in range(8) if j!=p])
        omit.append({k:[rest['B'][k],rest['M'][k]] for k in ['passed','rawWireBytes','nonCached','ms','usdE7']})
    check(b['nonCached']>0 and b['ms']>0, 'denominator')
    time_ok = 10*m['ms']<=11*b['ms']
    quality = len(wins)>=2 and 100*m['nonCached']<=105*b['nonCached']
    economy = m['passed']>=b['passed'] and 10*m['nonCached']<=9*b['nonCached'] and all(
        k['nonCached'][1]<=k['nonCached'][0] for k in omit)
    advance = (not losses and m['rework']<=b['rework'] and time_ok and max(x[0] for x in delta)<=1024 and (quality or economy))
    groups = {k:pair(costs,g) for k,g in [('additive',range(6)),('rows24',[0,1]),('rows64',[2,3]),('rows128',[4,5]),
              ('detail',[6]),('idle',[7]),('Bfirst',[0,2,4,6]),('Mfirst',[1,3,5,7])]}
    return dict(columns=columns,groups=groups,firstDelta=delta,wins=wins,losses=losses,lessRaw=less,moreRaw=more,
                omit=omit,betweenMs=elapsed-b['ms']-m['ms'],quality=quality,economy=economy,timeWithinLimit=time_ok,
                decision='REPLICATE_ON_NEW_PROJECTS' if advance else 'NO_PROMOTION')
