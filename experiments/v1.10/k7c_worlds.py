"""Generate one-change neighbors. No changes to the K7 fixture, oracle, or archived experiments."""
from collections import defaultdict
from copy import deepcopy
import csv
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k4_replay import authorized_files, git, write
from k5_replay import BASE, seed
from k7_oracle import CASES, CODES, HERE, OLD, check, digest, expected, output, parse

SPEC = HERE/'k7c-cases.json'
check(digest(SPEC)=='833fc876c2b19c71e40112b6d35ae3090ce49c2269a53825331448343cf82fad', 'plan')
PLAN = json.loads(SPEC.read_bytes())
check(PLAN['source']==digest(HERE/'k7-cases.json') and PLAN['prepared']==digest(HERE/'k7-saved.json'), 'K7 input')


def change(j):
    p, i, up, down, n = PLAN['changes'][j]
    f = deepcopy(CASES[p])
    file = f['previous' if i==2 else 'current']
    rows = list(csv.reader(StringIO(file['csv'])))
    for row, delta in [(up,n), (down,-n)]:
        rows[row][2] = str(int(rows[row][2])+delta)
        check(10<=int(rows[row][2])<=99, 'same footprint')
    new = '\n'.join(','.join(r) for r in rows)
    check(len(new)==len(file['csv']) and new!=file['csv'], 'neighbor')
    file['csv'] = new
    return p, i, f


def world(j):
    """A single trusted source: derive a new diff only for an approved change to prior work."""
    if j<8:
        return dict(p=j, f=CASES[j], patch=OLD[j]['patch'])
    p, i, f = change(j-8)
    patch = OLD[p]['patch']
    if i==2:
        name, text = f['previous']['name'], f['previous']['csv']
        with tempfile.TemporaryDirectory(prefix='k7c-table-') as folder:
            src, dest = (Path(folder).resolve()/k for k in ('source','dest'))
            revision = seed(src)
            check(revision==seed(dest)==OLD[p]['witness']['revision'], 'base')
            write(src, {name:text})
            git(src,'add','--',name)
            patch = git(src,'diff','--cached','--no-renames',revision,'--',name)
            check(len(patch)==len(OLD[p]['patch']) and patch!=OLD[p]['patch'], 'patch footprint')
            check(git(dest,'apply','--check','-',data=patch.encode())==0 and
                  authorized_files(dest,BASE)==BASE, 'apply check')
            check(git(dest,'apply','-',data=patch.encode())==0, 'restore')
            target = BASE | {name:text}
            check(authorized_files(dest,target)==target, 'neighbor bytes')
    return dict(p=p,f=f,patch=patch)


def truth(p, f):
    if p==7:
        return dict(J=43,K=28,L=54,M=37)
    use = ['current','previous'] if p<4 else ['previous'] if p<6 else ['current']
    axis = f['header'].split(',')[0]
    groups = defaultdict(list)
    for which in use:
        reader = csv.DictReader(StringIO(f[which]['csv']))
        x,y = reader.fieldnames[-2:]
        for r in reader:
            groups[r[axis]].append((int(r[x]),int(r[y])))
    def value(rows):
        if p==5:
            return max(x for x,_ in rows)
        x,y = map(sum,zip(*rows))
        return [x+y,5*x+2*y,x-y,(x+2*y+29)//30,x+y,None,x-y][p]
    return {k:value(rows) for k,rows in groups.items()}


def view(source, arm):
    p,f = source['p'],source['f']
    texts = [f['current'],dict(name=OLD[p]['name'],csv=source['patch'])]
    if arm=='F':
        texts.append(f['previous'])
    answers, listing = {}, []
    for i,file in enumerate(texts):
        name,s = file['name'],file['csv']
        answers[f'E{i}'] = s
        size = len(s.encode())
        desc = f'{size} bytes.'
        if i!=1:
            header,*rows = s.splitlines()
            desc = f'{len(rows)} data rows, {size} bytes; header: {header}.'
            a,b,u,v = header.split(',')
            for code, k, axis in [('A',a,0),('B',b,1)]:
                records = list(csv.reader(rows))
                result = [f'{k},{u},{v}']
                for key in sorted({r[axis] for r in records}):
                    selected = [r for r in records if r[axis]==key]
                    result.append(','.join([key,*[str(sum(int(r[c]) for r in selected)) for c in (2,3)]]))
                answers[code+str(i)] = '\n'.join(result)
        listing.append(f'{name}: {desc}')
        answers[f'I{i}'] = listing[-1]
    answers['L'] = '\n'.join(listing)
    check(answers.keys()==CODES[arm], 'all legal actions')
    return answers


def evaluate(sources, projections):
    check(len(sources)==len(projections)==8+len(PLAN['changes']), 'world count')
    variants, checks = [], []
    for j,(s,observation) in enumerate(zip(sources,projections)):
        p, f = s['p'], s['f']
        check(f['task']==CASES[p]['task'] and f['header']==CASES[p]['header'] and all(
            f[k]['name']==CASES[p][k]['name'] for k in ('current','previous')), 'entry')
        goal = truth(p,f)
        check(goal==observation['expected'] and (j>=8 or goal==expected(p)), 'business oracle')
        delta, passed = {}, {}
        for arm in 'PF':
            actual = observation['arms'][arm]
            texts = view(s,arm)
            check(actual['out']==texts, 'observed responses')
            base = {k:output(p,arm,k) for k in CODES[arm]}
            diff = sorted(k for k in base if base[k]!=texts[k])
            check(not any(k[0] in 'LI' for k in diff) and (j>=8 or not diff), 'unexpected discriminator')
            delta[arm] = diff
            passed[arm] = parse(p,actual['content'].encode())==goal
        checks.append(passed)
        if j>=8:
            variants.append(dict(p=p,source=PLAN['changes'][j-8][1],changed=goal!=expected(p),delta=delta,
                                 passed=passed))
    return variants,checks
