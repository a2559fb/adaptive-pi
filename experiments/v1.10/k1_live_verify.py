"""Read-only reconstruction for the stopped ENV-K1 batch. Never invokes a provider."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k1_ledger import Ledger, charges
from k1_score import segment
from k1_oracle import CASES, HERE, MODEL, ROOT, SCHEDULE, check, compact, digest, expected, shape, validate

REFERENCE = '76a3e42f9353ae376e644d4b3c4b34aa04128b7e'
PUBLIC = ROOT/'experiments/data/v1.10/k1-live.json'
PREFLIGHT = ROOT/'experiments/data/v1.10/k1-preflight.json'
RUNNER = '7a6a6bd776d3ed47bf325ac04ff11d06f56d672a309658b717b6346338f036da'
LOCKS = '2e0080dd8228f121bfb629c04273f6719091ad285795de20a7deb8fe1f973526'
SOURCES_SHA = {'dry.jsonl': '7f69762930be3cf0670671399a399b6573db4076bb7c3d592e31b9cbf854fe6c',
               'tasks.jsonl': 'bb80f12b3de5211445f23e263babd5c8b6fad4c4bca33a3f9d9d6bbe13b8ac4f'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
ANCHOR = dict(runner=RUNNER, rates=RATES, locks=LOCKS)


def bindings():
    check(digest(PREFLIGHT) == 'db2453ad4ed6ed13b660705b9469e0625249edb91785b24fd1ead28f8c87a0d4', 'preflight')
    hashes = json.loads(PREFLIGHT.read_bytes())['hashes']
    for name, value in hashes.items():
        check(digest(ROOT/name) == value, name)
    paths = ['docs/v1.10-env-k1-plan.md']
    paths.extend('experiments/v1.10/'+s for s in ('k1-cases.json', 'k1-work.mjs', 'k1-run.mjs', 'k1-sim.mjs',
                 'i16-project.mjs', 'i16-cases.json', 'i16-flight.mjs', 'i16-sim.mjs'))
    paths.extend('node_modules/@earendil-works/'+s for s in ('pi-ai/dist/api/openai-responses.js',
                 'pi-ai/dist/api/openai-responses-shared.js', 'pi-coding-agent/dist/core/model-runtime.js',
                 'pi-coding-agent/dist/core/tools/write.js', 'pi-coding-agent/dist/core/tools/read.js'))
    paths.append('node_modules/openai/client.mjs')
    check(sha256(compact({p: hashes[p] for p in paths}).encode()).hexdigest() == LOCKS, 'runner bindings')
    for path in [PREFLIGHT, HERE/'k1_live_verify.py']:
        hashes[str(path.relative_to(ROOT))] = digest(path)
    return hashes


def dry_bytes():
    rows = [dict(mode='dry', anchor=ANCHOR), *[dict(name=k, shapes=v) for k, v in validate().items()], dict(passed=True)]
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == SOURCES_SHA['dry.jsonl'], '272 preflight encodings')
    return raw


def aggregate(paths, label, n):
    c = Counter()
    for p in range(n):
        c.update(paths[p][label])
    return dict(c)


def packet(rows, tail):
    """Check only this observed prefix. Do not synthesize missing branches or score the full design."""
    dry_bytes()
    check([(r['p'],r['engine']) for r in rows] == SCHEDULE[:8], 'observed order')
    paths, physical, prefixes = [{} for _ in range(4)], Counter(), Counter()
    for i,row in enumerate(rows):
        p, e, parts = row['p'],row['engine'],row['parts']
        check(list(parts)==['P',*(CASES[p]['branches'] if i<7 else '')], 'observed branches')
        prefix = parts['P']
        pre,prior = segment(p,e,'P',prefix,[])
        check(prefix['outcome']=='split' and prior==[['E','T']], 'observed split')
        physical.update(pre)
        prefixes.update(pre)
        for arm in list(parts)[1:]:
            leaf = parts[arm]
            check(leaf['outcome']=='written' and not leaf['frames'][-1]['batch'], 'submission')
            c,_ = segment(p,e,arm,leaf,prior)
            physical.update(c)
            c.update(pre)
            check(c['ms']<=180000 and c['jobs']==c['askedJobs'] and c['reads']==c['askedReads'], 'path')
            passed = leaf['values']==expected(p)
            c.update(dict(passed=int(passed),rework=int(not passed)))
            paths[p][e+arm] = dict(c)
    check(physical['requests']==26 and physical['missingCacheWrite']==26 and not physical['missingReasoning'], 'observed counts')
    for k in physical:
        # The final S prefix reached neither terminal branch. All other prefixes serve two paths.
        check(sum(x[k] for row in paths for x in row.values())==physical[k]+prefixes[k]-2*pre[k], 'shared '+k)
    wire = shape(3,'S','N',[['E','T']])
    attempt, sdk, stop = tail['attemptMs'],tail['sdkMs'],tail['elapsedMs']
    check(tail==dict(cell=[3,'S','N'],step=1,ordinal=26,readBytes=len(CASES[3]['N'].encode()),bytes=wire['bytes'],
                     attemptMs=attempt,sdkMs=sdk,elapsedMs=stop,after='sdk',http=None,terminal=None,
                     sdkStop='aborted',sdkVector=[0]*6,usage=None,usdE7=None,delivery=None), 'unknown tail')
    check(physical['ms']<=attempt<=sdk<=stop<=900000 and attempt<=855001 and
          physical['usdE7']+276480<=4200000, 'time and final reservation')
    # Only the attempted body and the saved read are known for the interrupted continuation.
    observed = dict(attempts=physical['requests']+1, bodyBytes=physical['bodyBytes']+tail['bytes'],
                    reads=physical['reads']+1, readBytes=physical['readBytes']+tail['readBytes'],
                    elapsedMs=stop, unknownUsage=1, totalUsage=None, totalUsdE7=None)
    delta = []
    for p in range(4):
        ss,qq = [next(r for r in rows if (r['p'],r['engine'])==(p,e)) for e in 'SQ']
        a,b = [r['parts']['P']['frames'][0] for r in (ss,qq)]
        delta.append([b['bytes']-a['bytes'],b['usage'][0]-a['usage'][0]])
    four = {col:aggregate(paths,col,3) for col in ['SN','QN','SR','QR']}
    q = {col:aggregate(paths,col,4) for col in ['QN','QR']}
    return dict(study='ENV-K1',reference=REFERENCE,hashes=bindings(),resource='Proxy/'+MODEL,effort='low',
                ratesPerMillion=RATES,production_change=False,astra_requests=0,natural_tasks=0,provider_bill_verified=False,
                plannedProjects=8,plannedStarts=16,openedStarts=8,independentDiskWitness=False,rows=rows,interrupted=tail,
                observed=observed,settledSegments=dict(physical),prefixes=dict(prefixes),firstDelta=delta,
                deliveredPaths=paths,threeCompleteProjects=four,fourQProjects=q,
                primary='QN-SN',fullComparison=None,decision='HOLD_INCOMPLETE')


def inspect(events):
    ledger = Ledger(events)
    rows = []
    for i,(p,e) in enumerate(SCHEDULE[:8]):
        prefix,fork = ledger.segment(p,e,'P')
        check(fork==[['E','T']], 'split before saved result')
        parts = {'P':prefix}
        if i<7:
            for arm in CASES[p]['branches']:
                parts[arm],extra = ledger.segment(p,e,arm,fork,prefix['ms'])
                check(not extra, 'no recursive split')
        rows.append(dict(p=p,engine=e,parts=parts))
    check(len(ledger.shapes)==26 and len(ledger.files)==14, 'closed segments')
    opening = ledger.take('open')
    check((opening['p'],opening['engine'],opening['arm'])==(3,'S','N'), 'last owner')
    ledger.result(3,'N','T',0,1,[])
    turn = ledger.take('start')
    check((turn['ordinal'],turn['step'])==(26,1), 'last request')
    attempt = ledger.take('attempt')
    wire = shape(3,'S','N',fork)
    check({k:attempt[k] for k in wire}==wire, 'last egress')
    sdk = ledger.take('sdk')
    check(sdk['identity'] is True and sdk['stop']=='aborted' and sdk['vector']==[0]*6, 'aborted SDK placeholder')
    stop = ledger.take('stop')
    check(ledger.pos==len(events) and stop['disposition']=='hold' and stop['after']=='sdk' and
          stop['requests']==27 and stop['spent']==ledger.spent, 'failed attempt not settled')
    tail = dict(cell=[3,'S','N'],step=turn['step'],ordinal=turn['ordinal'],readBytes=len(CASES[3]['N'].encode()),
                bytes=wire['bytes'],attemptMs=attempt['ms'],sdkMs=sdk['ms'],elapsedMs=stop['ms'],after=stop['after'],
                http=None,terminal=None,sdkStop=sdk['stop'],sdkVector=sdk['vector'],usage=None,usdE7=None,delivery=None)
    result = packet(rows,tail)
    known = result['settledSegments']
    check(known['usdE7']==ledger.spent and known['jobs']==ledger.jobs, 'independent counts')
    return result


def rebuild(folder):
    runner = folder.parent/'k1-live.mjs'
    check(not folder.is_symlink() and not runner.is_symlink() and digest(runner) == RUNNER, 'runner')
    for name, value in SOURCES_SHA.items():
        check(not (folder/name).is_symlink() and digest(folder/name) == value, 'evidence binding')
    check((folder/'dry.jsonl').read_bytes() == dry_bytes(), 'dry run')
    header, *events = map(json.loads, (folder/'tasks.jsonl').read_bytes().splitlines())
    check(header == dict(mode='tasks', anchor=ANCHOR), 'anchor')
    return inspect(events)


def audit_csv(data):
    buf = StringIO()
    w = csv.writer(buf,lineterminator='\n')
    w.writerow('ordinal p engine arm step bytes input output cacheRead cacheWrite total reasoning usdE7 outcome'.split())
    n = 0
    for row in data['rows']:
        for arm,part in row['parts'].items():
            for j,fr in enumerate(part['frames']):
                w.writerow([n,row['p'],row['engine'],arm,j+int(arm!='P'),fr['bytes'],*fr['usage'],
                            charges(fr['usage'])['usdE7'],part['outcome'] if j==len(part['frames'])-1 else 'query'])
                n += 1
    tail = data['interrupted']
    w.writerow([n,*tail['cell'],tail['step'],tail['bytes'],*([None]*7),'unknown_aborted'])
    return buf.getvalue().encode()


def verify(folder=None):
    raw = PUBLIC.read_bytes()
    d = json.loads(raw)
    check(compact(packet(d['rows'], d['interrupted'])) == compact(d), 'public arithmetic')
    if folder:
        names = set(SOURCES_SHA) | {'result.json', 'audit.csv'}
        check(not folder.is_symlink() and {p.name for p in folder.iterdir()} == names | {'SHA256SUMS'} and
              all(not p.is_symlink() and p.is_file() for p in folder.iterdir()), 'archive files')
        for line in (folder/'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in names and digest(folder/name) == h, 'checksum')
            names.remove(name)
        check(not names and (folder/'result.json').read_bytes() == raw and (folder/'audit.csv').read_bytes() == audit_csv(d)
              and compact(rebuild(folder)) == compact(d), 'archive reconstruction')
    print('saved' if folder else 'public arithmetic', d['decision'], '26 metered + 1 unknown; 14 archived submissions; no disk witness')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
