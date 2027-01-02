"""All planned starts, including failures. Distinguish received results from wire copies."""
from collections import Counter
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k3_oracle import CASES, CODES, SCHEDULE, check, compact, expected, output, shape
from k3_ledger import charges

GROUPS = dict(named=[0,1], exported=[2,3], combined=[4,5], detail=[6], idle=[7],
              Dfirst=[0,2,4,6], Mfirst=[1,3,5,7])


def measure(row):
    p,arm = row['p'],row['arm']
    frames = row['frames']
    result,values = row['outcome'],row['values']
    check(1<=len(frames)<=4 and type(row['ms']) is int and 0<=row['ms']<=240000, 'path')
    check(result in ['written','length','exhausted','format','multiple','noWrite','characters'], 'result')
    check((result=='written')==(values is not None), 'file required')
    if values is not None:
        check(0<row['fileBytes']<=512 and type(values) is dict and 1<=len(values)<=8 and all(
              re.fullmatch('[A-DJ-M]',k) and type(v) is int and 0<=v<=999999 for k,v in values.items()), 'values')
    else:
        check(not row['fileBytes'], 'unexpected file')
    base = shape(p,'D',[])['bytes']
    attached = shape(p,arm,[])['bytes']-base
    c = Counter(dict(ms=row['ms'],rawReads=0,rawRows=0,rawBytes=0,rawWireBytes=0,rawWireRows=0,
                     otherReads=0,otherWireBytes=0,stats=0,statBytes=0,statWireBytes=0,
                     lists=0,listBytes=0,listWireBytes=0,jobs=0,jobBytes=0,jobWireBytes=0,otherJobs=0,
                     afterRaw=0,withRaw=0,beforeRaw=0,inputRows=0,afterList=0,withList=0,beforeList=0,
                     firstBytes=base+attached,baseBytes=len(frames)*base,attachedBytes=len(frames)*attached,
                     reasoning=0,missingReasoning=0,missingCacheWrite=0,knownCacheWrite=0))
    prior, seen = [], set()
    for j,fr in enumerate(frames):
        check(type(fr['ms']) is int and 0<=fr['ms']<=75001 and fr['bytes']==shape(p,arm,prior)['bytes'], 'frame')
        c.update(charges(fr['usage']))
        _,_,_,w,_,r = fr['usage']
        batch = fr['batch']
        check(type(batch) is list and len(batch)<=8 and set(batch)<=CODES, 'calls')
        c.update(dict(requests=1,bodyBytes=fr['bytes'],reasoning=r or 0,missingReasoning=int(r is None),
                      knownCacheWrite=w or 0,missingCacheWrite=int(w is None),requested=len(batch)))
        copies = len(frames)-1-j
        if not copies:
            if result=='exhausted':
                check(j==3 and batch, 'turn cap')
            else:
                check(len(batch)<={'length':0,'noWrite':0,'multiple':6}.get(result,7), 'terminal queries')
            break
        check(batch, 'empty query')
        for code in batch:
            text = output(p,code)
            size = len(text.encode())
            wire = (len(compact(text).encode())-2)*copies
            if code=='L':
                c.update(dict(lists=1,listBytes=size,listWireBytes=wire))
                continue
            i = int(code[1])
            other = i not in CASES[p]['wanted']
            n = CASES[p]['files'][i]['csv'].count('\n')
            if code[0]=='I':
                c.update(dict(stats=1,statBytes=size,statWireBytes=wire))
            elif code[0]=='E':
                c.update(dict(rawReads=1,rawBytes=size,rawWireBytes=wire,rawRows=n,rawWireRows=n*copies,
                              otherReads=int(other),otherWireBytes=wire if other else 0))
            else:
                c.update(dict(jobs=1,inputRows=n,jobBytes=size,jobWireBytes=wire,otherJobs=int(other)))
                for op,label in [('E'+code[1],'Raw'),('L','List')]:
                    when = 'after' if op in seen else 'with' if op in batch else 'before'
                    c[when+label] += 1
        seen.update(batch)
        prior.append(batch)
    times = row['jobMicros']
    check(len(times)==c['jobs'] and all(type(t) is int and t>=0 for t in times) and
          sum(times)<=(row['ms']+1)*1000 and sum(fr['ms'] for fr in frames)<=row['ms'], 'timing')
    c['framingBytes'] = c['bodyBytes']-sum(c[k+'Bytes'] for k in ['base','attached','rawWire','statWire','listWire','jobWire'])
    check(c['framingBytes']>=0 and c['jobs']==c['afterRaw']+c['withRaw']+c['beforeRaw'], 'parts')
    passed = values==expected(p)
    c.update(dict(passed=int(passed),rework=int(not passed),noRawPassed=int(passed and not c['rawReads']),jobMicros=sum(times)))
    return dict(c)


def pair(costs, indices):
    out = {}
    for arm in 'MD':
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
            check(spent+317440<=3600000 and attempts<64, 'reservation')
            spent += charges(fr['usage'])['usdE7']
            attempts += 1
        key = row['p'],row['arm']
        costs[key] = measure(row)
        first = row['frames'][0]
        initial[key] = first['bytes'],first['usage'][0]
    columns = pair(costs,range(8))
    m,d = columns['M'],columns['D']
    check(m['usdE7']+d['usdE7']==spent and m['requests']+d['requests']==attempts, 'physical counts')
    check(type(elapsed) is int and m['ms']+d['ms']<=elapsed<=900000, 'elapsed')
    delta, wins, losses, less, more, omit = [],[],[],[],[],[]
    for p in range(8):
        left,right = costs[p,'M'],costs[p,'D']
        delta.append([y-x for x,y in zip(initial[p,'M'],initial[p,'D'],strict=True)])
        if left['passed']!=right['passed']:
            (wins if right['passed'] else losses).append(p)
        if left['passed'] and right['passed'] and left['rawWireBytes']!=right['rawWireBytes']:
            (less if right['rawWireBytes']<left['rawWireBytes'] else more).append(p)
        rest = pair(costs,[j for j in range(8) if j!=p])
        omit.append({k:[rest['M'][k],rest['D'][k]] for k in ['passed','rawWireBytes','nonCached','ms','usdE7']})
    check(m['nonCached']>0 and m['ms']>0, 'denominator')
    time_ok = 10*d['ms']<=11*m['ms']
    quality = len(wins)>=2 and 100*d['nonCached']<=105*m['nonCached']
    economy = d['passed']>=m['passed'] and 10*d['nonCached']<=9*m['nonCached'] and all(
        k['nonCached'][1]<=k['nonCached'][0] for k in omit)
    advance = (not losses and d['rework']<=m['rework'] and time_ok and max(x[0] for x in delta)<=1024 and (quality or economy))
    return dict(primary='D-M',columns=columns,groups={k:pair(costs,g) for k,g in GROUPS.items()},firstDelta=delta,
                wins=wins,losses=losses,lessRaw=less,moreRaw=more,omit=omit,betweenMs=elapsed-m['ms']-d['ms'],
                quality=quality,economy=economy,timeWithinLimit=time_ok,
                decision='REPLICATE_ON_NEW_PROJECTS' if advance else 'NO_PROMOTION')
