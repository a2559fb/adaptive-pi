"""Necessary observations on the unmodified project and finite attainment checks."""
from itertools import combinations, permutations
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from k7_oracle import CODES, SCHEDULE, check, compact, expected, output, shape
from k7c_worlds import PLAN


def minimal(codes, differences):
    # Increasing cardinality: any superset of a cover is unnecessary.
    # No distinguishing observation => no cover. No changed required answer => the empty cover.
    found = []
    for size in range(len(codes)+1):
        for group in combinations(sorted(codes),size):
            trial = frozenset(group)
            if any(known<=trial for known in found):
                continue
            if all(trial.intersection(d) for d in differences):
                found.append(trial)
    return [sorted(g) for g in found]


def wire(p,arm,batches):
    return sum(shape(p,arm,batches[:j])['bytes'] for j in range(len(batches)+1))


def cost(p,arm,actions):
    texts = [output(p,arm,k) for k in actions]
    jobs = [k for k in actions if k[0] in 'AB']
    raw = {k:len(output(p,arm,k).encode()) for k in CODES[arm] if k[0]=='E'}
    return dict(queries=len(actions),oldBytes=sum(raw.get(k,0) for k in actions if k in ('E1','E2')),
                wireBytes=wire(p,arm,[actions] if actions else []),rawBytes=sum(raw.get(k,0) for k in actions),
                resultBytes=sum(len(s.encode()) for s in texts),resultWire=sum(len(compact(s).encode())-2 for s in texts),
                jobs=len(jobs),jobRows=sum(output(p,arm,'E'+k[1]).count('\n') for k in jobs))


def row(p,arm,variants,checks,actual):
    tests = [v for v in variants if v['p']==p]
    targets = [v['delta'][arm] for v in tests if v['changed']]
    covers = minimal(CODES[arm],targets)
    check(all(len(g)<=8 for g in covers), 'too many actions for a single batch')
    # Retaining a single copy of each action cannot lengthen the final input.
    # Earlier input frames are nonnegative, call ordinals are consecutive decimal numbers.
    choices = [cost(p,arm,list(seq)) for g in covers for seq in permutations(g)]
    actions = PLAN[arm][p]
    witness = cost(p,arm,actions)
    check(actual['plan']==actions and actual['wireBytes']==witness['wireBytes'] and actual['jobs']==witness['jobs']
          and actual['jobRows']==witness['jobRows'] and actual['resultBytes']==witness['resultBytes'], 'host vs projection')
    passed = actual['values']==expected(p)
    check(passed==checks[p][arm], 'base witness')
    guarantee = passed and all(t['passed'][arm] for t in tests)
    bounds = {k:min(x[k] for x in choices) for k in ['queries','oldBytes','wireBytes']} if choices else None
    reached = bool(guarantee and bounds and all(witness[k]==v for k,v in bounds.items()))
    return dict(p=p,arm=arm,covers=covers,orders=len(choices),bounds=bounds,
                witness=witness,firstPass=passed,allPass=guarantee,reached=reached,actual=actual)


def report(variants, checks, actual):
    check([(r['p'],r['arm']) for r in actual]==SCHEDULE, 'observations')
    rows = [row(p,a,variants,checks,r) for (p,a),r in zip(SCHEDULE,actual,strict=True)]
    by = {(r['p'],r['arm']):r for r in rows}
    eligible = [p for p in range(8) if all(by[p,a]['reached'] for a in 'PF')]
    new = [p for p in eligible if p<5 and by[p,'P']['bounds']['oldBytes']>0==by[p,'F']['bounds']['oldBytes']]
    def totals(indices):
        return {arm:{k:sum(by[p,arm]['witness'][k] for p in indices) for k in rows[0]['witness']} for arm in 'PF'}
    # These two layouts are local encodings only; neither is counted as an additional delivery.
    sensitivity = []
    for p in eligible:
        held, adapted = PLAN['P'][p],PLAN['F'][p]
        sensitivity.append(dict(p=p,sameP=cost(p,'F',held)['wireBytes'],
                                splitF=wire(p,'F',[[a] for a in adapted]) if p<4 else None))
    changed = [j for j,v in enumerate(variants) if v['changed']]
    keep = len(new)>=2 and len(eligible)==8 and changed==list(range(11))
    return dict(rows=rows,neighbors=variants,eligible=eligible,newNoOld=new,sensitivity=sensitivity,
                totals=totals(eligible),combined=totals([p for p in eligible if p<4]),
                decision='KEEP_OPTIONAL_INPUT_HYPOTHESIS' if keep else 'NO_PROMOTION')
