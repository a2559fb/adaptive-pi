"""All planned starts, including failures. Distinguish received results from wire copies."""
from collections import Counter
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k7_oracle import files, CODES, SCHEDULE, check, compact, expected, output, shape
from k7_ledger import charges

GROUPS = dict(combined=[0,1,2,3], priorSum=[4], detail=[5], replaced=[6], idle=[7],
              Pfirst=[0,2,4,6], Ffirst=[1,3,5,7])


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
    base = shape(p,'P',[])['bytes']
    extra = shape(p,arm,[])['bytes']-base
    data = files(p,arm)
    c = Counter(dict(ms=row['ms'],rawReads=0,rawRows=0,rawBytes=0,rawWireBytes=0,rawWireRows=0,
                     stats=0,statBytes=0,statWireBytes=0,lists=0,listBytes=0,listWireBytes=0,
                     jobs=0,jobBytes=0,jobWireBytes=0,inputRows=0,afterRaw=0,withRaw=0,beforeRaw=0,
                     oldJobs=0,oldInputRows=0,oldAfter=0,oldWith=0,oldBefore=0,duplicateOld=0,
                     firstBytes=base+extra,baseBytes=len(frames)*base,extraBytes=len(frames)*extra,
                     mountedBytes=sum(len(f['csv'].encode()) for f in data),
                     restoredBytes=len(data[2]['csv'].encode()) if arm=='F' else 0,
                     reasoning=0,missingReasoning=0,missingCacheWrite=0,knownCacheWrite=0))
    for t in ('current','patch','restored'):
        c.update({t+k:0 for k in ('Reads','WireBytes','BodyBytes')})
    prior, seen = [], set()
    for j,fr in enumerate(frames):
        check(type(fr['ms']) is int and 0<=fr['ms']<=75001 and fr['bytes']==shape(p,arm,prior)['bytes'], 'frame')
        c.update(charges(fr['usage']))
        _,_,_,w,_,r = fr['usage']
        batch = fr['batch']
        check(type(batch) is list and len(batch)<=8 and set(batch)<=CODES[arm], 'calls')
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
            text = output(p,arm,code)
            size = len(text.encode())
            wire = (len(compact(text).encode())-2)*copies
            if code=='L':
                c.update(dict(lists=1,listBytes=size,listWireBytes=wire))
                continue
            i = int(code[1])
            n = files(p)[0 if i==0 else 2]['csv'].count('\n')
            if code[0]=='I':
                c.update(dict(stats=1,statBytes=size,statWireBytes=wire))
            elif code[0]=='E':
                c.update(dict(rawReads=1,rawBytes=size,rawWireBytes=wire,rawRows=n,rawWireRows=n*copies))
                which = ['current','patch','restored'][i]
                c.update({which+'Reads':1,which+'BodyBytes':size,which+'WireBytes':wire})
            else:
                c.update(dict(jobs=1,inputRows=n,jobBytes=size,jobWireBytes=wire))
                versions = {'E1','E2'} if i==2 else {'E0'}
                when = 'after' if seen & versions else 'with' if versions.intersection(batch) else 'before'
                c[when+'Raw'] += 1
                if i==2:
                    c.update(dict(oldJobs=1,oldInputRows=n))
                    c['old'+when.title()] += 1
        seen.update(batch)
        prior.append(batch)
    c['duplicateOld'] = int({'E1','E2'}<=seen)
    times = row['jobMicros']
    check(len(times)==c['jobs'] and all(type(t) is int and t>=0 for t in times) and
          sum(times)<=(row['ms']+1)*1000 and sum(fr['ms'] for fr in frames)<=row['ms'], 'timing')
    c['framingBytes'] = c['bodyBytes']-sum(c[k+'Bytes'] for k in ['base','extra','rawWire','statWire','listWire','jobWire'])
    check(c['framingBytes']>=0 and c['jobs']==c['afterRaw']+c['withRaw']+c['beforeRaw'], 'parts')
    check(c['rawWireBytes']==sum(c[k+'WireBytes'] for k in ['current','patch','restored']) and
          c['oldJobs']==c['oldBefore']+c['oldWith']+c['oldAfter'], 'source totals')
    passed = values==expected(p)
    c.update(dict(passed=int(passed),rework=int(not passed),noRawPassed=int(passed and not c['rawReads']),
                  noOldRawPassed=int(passed and not {'E1','E2'}.intersection(seen)),jobMicros=sum(times)))
    return dict(c)


def pair(costs, indices):
    out = {}
    for arm in 'PF':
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
    base,mounted = columns['P'],columns['F']
    check(base['usdE7']+mounted['usdE7']==spent and base['requests']+mounted['requests']==attempts, 'physical counts')
    check(type(elapsed) is int and base['ms']+mounted['ms']<=elapsed<=900000, 'elapsed')
    delta, wins, losses, less, more, omit = [],[],[],[],[],[]
    for p in range(8):
        left,right = costs[p,'P'],costs[p,'F']
        delta.append([y-x for x,y in zip(initial[p,'P'],initial[p,'F'],strict=True)])
        if left['passed']!=right['passed']:
            (wins if right['passed'] else losses).append(p)
        if left['passed'] and right['passed'] and left['rawWireBytes']!=right['rawWireBytes']:
            (less if right['rawWireBytes']<left['rawWireBytes'] else more).append(p)
        rest = pair(costs,[j for j in range(8) if j!=p])
        omit.append({k:[rest['P'][k],rest['F'][k]] for k in ['passed','rawWireBytes','nonCached','ms','usdE7']})
    check(base['nonCached']>0 and base['ms']>0, 'denominator')
    time_ok = 10*mounted['ms']<=11*base['ms']
    quality = len(wins)>=2 and 100*mounted['nonCached']<=105*base['nonCached']
    economy = mounted['passed']>=base['passed'] and 10*mounted['nonCached']<=9*base['nonCached'] and all(
        k['nonCached'][1]<=k['nonCached'][0] for k in omit)
    advance = (not losses and mounted['rework']<=base['rework'] and time_ok and max(x[0] for x in delta)<=1024 and (quality or economy))
    return dict(primary='F-P',columns=columns,groups={k:pair(costs,g) for k,g in GROUPS.items()},firstDelta=delta,
                wins=wins,losses=losses,lessRaw=less,moreRaw=more,omit=omit,betweenMs=elapsed-base['ms']-mounted['ms'],
                quality=quality,economy=economy,timeWithinLimit=time_ok,
                decision='REPLICATE_ON_NEW_PROJECTS' if advance else 'NO_PROMOTION')
