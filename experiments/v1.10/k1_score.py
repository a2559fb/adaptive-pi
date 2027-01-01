"""ENV-K1: count a physical prefix once, include it in every path depending on it."""
from collections import Counter
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k1_oracle import CASES, SCHEDULE, check, expected, output, shape
from k1_ledger import charges

COLUMNS = ('SN','QN','SR','QR')
CONTRASTS = [('SN','QN'),('SR','QR'),('SN','SR'),('QN','QR')]


def segment(p, engine, arm, part, inherited):
    prior = list(inherited)
    frames, outcome, values = part['frames'],part['outcome'],part['values']
    check(1 <= len(frames) <= 4-len(prior) and type(part['ms']) is int and part['ms'] <= 180000, 'path length')
    check(outcome in ('split','written','multiple','characters','format','length','noWrite','exhausted'), 'outcome')
    check((outcome=='written')==(values is not None), 'submission')
    if values is not None:
        check(type(values) is dict and 1<=len(values)<=8 and all(re.fullmatch('[A-DJ-M]',k) and
              type(v) is int and 0<=v<=999999 for k,v in values.items()) and 0<part['fileBytes']<=512, 'values')
    else:
        check(part['fileBytes']==0, 'no file')
    c = Counter(dict(reads=0,rawReads=0,savedReads=0,readBytes=0,jobs=0,inputRows=0,jobBytes=0,jobMicros=0,
                     askedJobs=0,askedReads=0,ms=part['ms'],reasoning=0,missingReasoning=0,missingCacheWrite=0,knownCacheWrite=0))

    def hit(code):
        size = len(output(p,arm,code).encode())
        if code in ('E','T'):
            c.update(dict(reads=1,rawReads=int(code=='E'),savedReads=int(code=='T'),readBytes=size))
        else:
            c.update(dict(jobs=1,inputRows=CASES[p]['size'],jobBytes=size))

    if inherited:
        for _ in range(inherited[-1].count('T')):
            hit('T')
    for j,fr in enumerate(frames):
        check(fr['bytes']==shape(p,engine,arm,prior)['bytes'] and type(fr['ms']) is int and 0<=fr['ms']<=45001,'frame')
        c.update(charges(fr['usage']))
        _,_,_,w,_,r = fr['usage']
        c.update(dict(requests=1,bodyBytes=fr['bytes'],reasoning=r or 0,missingReasoning=int(r is None),
                      knownCacheWrite=w or 0,missingCacheWrite=int(w is None)))
        batch = fr['batch']
        check(isinstance(batch,list) and len(batch)<=3 and set(batch)<=set('ETAB' if engine=='Q' else 'ET'), 'calls')
        jobs = sum(code in ('A','B') for code in batch)
        c.update(dict(askedJobs=jobs,askedReads=len(batch)-jobs))
        last = j==len(frames)-1
        if last and outcome!='split':
            if outcome=='exhausted':
                check(batch and len(prior)==3, 'turn cap')
            else:
                check(len(batch)<={'length':0,'noWrite':0,'multiple':1}.get(outcome,2), 'terminal siblings')
            break
        check(batch and len(prior)<3 and (arm=='P' and 'T' in batch)==last, 'split boundary')
        for code in batch:
            if code!='T' or arm!='P':
                hit(code)
        prior.append(batch)
    times = part['jobMicros']
    check(len(times)==c['jobs'] and all(type(t) is int and t>=0 for t in times), 'job evidence')
    c['jobMicros'] = sum(times)
    check(c['jobMicros'] <= (1+part['ms'])*1000 and sum(fr['ms'] for fr in frames)<=part['ms'], 'timing')
    return c,prior


def total(paths, col, indices):
    full = Counter()
    for p in indices:
        full.update(paths[p][col]['cost'])
    return dict(full)


def contrast(paths, left, right, idle_ok):
    wins, losses, fewer, more, omit = [],[],[],[],[]
    for p,row in enumerate(paths):
        a,b = row[left]['cost'],row[right]['cost']
        if a['passed']!=b['passed']:
            (wins if b['passed'] else losses).append(p)
        if a['passed'] and b['passed'] and a['jobs']!=b['jobs']:
            (fewer if b['jobs']<a['jobs'] else more).append(p)
        keep = [j for j in range(8) if j!=p]
        x,y = [total(paths,col,keep) for col in (left,right)]
        omit.append({k:[x[k],y[k]] for k in ['passed','nonCached','ms','usdE7']})
    a,b = [total(paths,col,range(8)) for col in (left,right)]
    check(a['nonCached'] > 0 and a['ms'] > 0, 'denominator')
    quality = len(wins)>=2 and 100*b['nonCached']<=105*a['nonCached']
    economy = b['passed']>=a['passed'] and 10*b['nonCached']<=9*a['nonCached'] and all(
        pair['nonCached'][1]<=pair['nonCached'][0] for pair in omit)
    time_ok = 10*b['ms']<=11*a['ms']
    new_stale = paths[6][right]['stale'] and not paths[6][left]['stale']
    advance = idle_ok and not losses and not new_stale and b['rework']<=a['rework'] and time_ok and (quality or economy)
    return dict(wins=wins,losses=losses,newStale=new_stale,fewerJobs=fewer,moreJobs=more,omit=omit,
                quality=quality,economy=economy,timeWithinLimit=time_ok,
                decision='REPLICATE_ON_NEW_PROJECTS' if advance else 'NO_PROMOTION')


def summarize(rows, elapsed):
    check([(r['p'],r['engine']) for r in rows]==SCHEDULE, 'all independent starts in order')
    paths = [{} for f in CASES]
    physical, prefixes = Counter(), Counter()
    first = [{} for f in CASES]
    for row in rows:
        p,e,parts = row['p'],row['engine'],row['parts']
        split = parts['P']['outcome']=='split'
        check(list(parts)==['P',*(CASES[p]['branches'] if split else '')], 'branch order')
        segment_costs, inherited = {}, []
        initial = parts['P']['frames'][0]
        first[p][e] = [initial['bytes'],initial['usage'][0]]
        for arm,part in parts.items():
            for frame in part['frames']:
                check(physical['requests']<112 and physical['usdE7']+276480<=4200000, 'physical reservation')
                physical.update(dict(requests=1,usdE7=charges(frame['usage'])['usdE7']))
            c,prior = segment(p,e,arm,part,inherited)
            if arm=='P':
                inherited = prior
                prefixes.update(c)
            segment_costs[arm] = c
            physical.update({k:v for k,v in c.items() if k not in ['requests','usdE7']})
        for variant in 'NR':
            c = segment_costs['P'].copy()
            leaf = parts['P']
            if split:
                c.update(segment_costs[variant])
                leaf = parts[variant]
            check(c['ms']<=180000 and c['jobs']<=c['askedJobs'] and c['reads']<=c['askedReads'], 'logical path')
            passed = leaf['values']==expected(p)
            c.update(dict(passed=int(passed),rework=int(not passed)))
            paths[p][e+variant] = dict(cost=dict(c),stale=p==6 and leaf['values']==expected(p,True))
    check(type(elapsed) is int and physical['ms']<=elapsed<=900000, 'batch deadline')
    columns = {k:total(paths,k,range(8)) for k in COLUMNS}
    for k in physical:
        check(sum(col[k] for col in columns.values()) == physical[k]+prefixes[k], 'prefix reconciliation: '+k)
    physical.update(dict(elapsedMs=elapsed,betweenMs=elapsed-physical['ms']))
    groups = {name:{k:total(paths,k,idx) for k in COLUMNS} for name,idx in [
        ('current',range(6)),('controls',[6,7]),('Sfirst',[0,2,4,6]),('Qfirst',[1,3,5,7]),
        ('Nfirst',[0,3,4,7]),('Rfirst',[1,2,5,6])]}
    delta = [[q['Q'][j]-q['S'][j] for j in (0,1)] for q in first]
    idle_ok = all(d[0]<=1024 for d in delta)
    contrasts = {right+'-'+left:contrast(paths,left,right,idle_ok) for left,right in CONTRASTS}
    return dict(physical=dict(physical),prefixes=dict(prefixes),firstDelta=delta,paths=paths,columns=columns,
                groups=groups,contrasts=contrasts,primary='QN-SN',decision=contrasts['QN-SN']['decision'])
