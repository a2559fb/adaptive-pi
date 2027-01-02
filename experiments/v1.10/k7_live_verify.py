"""Read-only reconstruction for the interrupted ENV-K7 batch. Never invokes a provider."""
import argparse
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k7_oracle import CASES, HERE, MODEL, ROOT, check, compact, digest, shape, validate, SCHEDULE

REFERENCE = '2d92ad36407865a76fad081693ca251e976c73ae'
PUBLIC = ROOT/'experiments/data/v1.10/k7-live.json'
PREFLIGHT = ROOT/'experiments/data/v1.10/k7-preflight.json'
RUNNER = 'd8953a96859435b6e35c6585690d4dff561e17d488fded78eb9521d037258af5'
LOCKS = '9e4588bc22fb40ee23ab1bc2481034cd53925973f0eef0a393007aa96dad09cc'
SOURCES_SHA = {'dry.jsonl': 'ca0c90415f955110b71946ee60c4a25ba57f23bf3047a366d4bdf06e37eb4ae4',
               'tasks.jsonl': 'b87e3cfb64463bd069fdb8a4c516229f3ab2f900156efd7f7af8c463b4f3ab09',
               'disk.json': '799097ab5806221f87a69dce8bb0f0a026201e45e524c4c807d7e71dccb5acea'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
ANCHOR = dict(runner=RUNNER, rates=RATES, locks=LOCKS)


def bindings():
    check(digest(PREFLIGHT) == 'fa904ff9d806f5cb245728b7f0a26bb21b8382bb2d54789c493e8c07a836875f', 'preflight')
    hashes = json.loads(PREFLIGHT.read_bytes())['hashes']
    for name, value in hashes.items():
        check(digest(ROOT/name) == value, name)
    paths = ['docs/v1.10-env-k7-plan.md']
    paths.extend('experiments/v1.10/'+s for s in ('k7-cases.json', 'k7-saved.json', 'k7-work.mjs', 'k7-run.mjs', 'k7-sim.mjs',
                 'i16-project.mjs', 'i16-cases.json', 'i16-flight.mjs', 'i16-sim.mjs'))
    paths.extend('node_modules/@earendil-works/'+s for s in ('pi-ai/dist/api/openai-responses.js',
                 'pi-ai/dist/api/openai-responses-shared.js', 'pi-coding-agent/dist/core/model-runtime.js',
                 'pi-coding-agent/dist/core/tools/write.js', 'pi-coding-agent/dist/core/tools/read.js'))
    paths.append('node_modules/openai/client.mjs')
    check(sha256(compact({p: hashes[p] for p in paths}).encode()).hexdigest() == LOCKS, 'runner bindings')
    for path in [PREFLIGHT, HERE/'k7_live_verify.py']:
        hashes[str(path.relative_to(ROOT))] = digest(path)
    return hashes


def dry_bytes():
    rows = [dict(mode='dry', anchor=ANCHOR), *[dict(name=k, shapes=v) for k, v in validate().items()], dict(passed=True)]
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == SOURCES_SHA['dry.jsonl'], '384 preflight encodings')
    return raw


def inspect(events, proof):
    """No attempt to infer a provider result from an SDK failure."""
    dry_bytes()
    p, arm = SCHEDULE[0]
    wire = shape(p, arm, [])
    check(len(events)==5, 'interrupted prefix')
    ms = [e['ms'] for e in events]
    check(all(type(n) is int and 0<=n<=900000 for n in ms) and ms==sorted(ms), 'clock')
    opening, start, attempt, sdk, stop = ms
    required = [dict(event='open',ms=opening,p=p,arm=arm),
                dict(event='start',ms=start,step=0,ordinal=0),
                dict(event='attempt',ms=attempt,**wire),
                dict(event='sdk',ms=sdk,identity=True,stop='error',vector=[0]*6),
                dict(event='stop',ms=stop,disposition='hold',after='sdk',requests=1,spent=0)]
    check(compact(events)==compact(required), 'unknown request must remain open')
    raw = ''.join(compact(r)+'\n' for r in [dict(mode='tasks',anchor=ANCHOR), *events]).encode()
    check(sha256(raw).hexdigest()==SOURCES_SHA['tasks.jsonl'], 'event bytes')
    disk = dict(status=1,directories=1,closed=0,sources=2,files=[])
    check(proof==dict(journal=SOURCES_SHA['tasks.jsonl'],witness=disk) and
          sha256((compact(proof)+'\n').encode()).hexdigest()==SOURCES_SHA['disk.json'], 'unfinished tree')
    interrupted = dict(cell=[p,arm],ordinal=0,step=0,bytes=wire['bytes'],timesMs=ms,
                       sdkStop='error',sdkVector=[0]*6,http=None,terminal=None,usage=None,usdE7=None,delivery=None)
    return dict(study='ENV-K7',reference=REFERENCE,hashes=bindings(),resource='Proxy/'+MODEL,effort='low',
                ratesPerMillion=RATES,natural_tasks=0,production_change=False,astra_requests=0,
                provider_bill_verified=False,projects=len(CASES),plannedStarts=len(SCHEDULE),openedStarts=1,
                disk=disk,interrupted=interrupted,attempts=1,settled=0,unknown=1,totalTokens=None,usdE7=None,
                fullComparison=None,decision='HOLD_INCOMPLETE')


def packet(times):
    a,b,c,d,e = times
    events = [dict(event='open',ms=a,p=0,arm='P'),dict(event='start',ms=b,step=0,ordinal=0),
              dict(event='attempt',ms=c,**shape(0,'P',[])),
              dict(event='sdk',ms=d,identity=True,stop='error',vector=[0]*6),
              dict(event='stop',ms=e,disposition='hold',after='sdk',requests=1,spent=0)]
    return inspect(events, dict(journal=SOURCES_SHA['tasks.jsonl'],
                               witness=dict(status=1,directories=1,closed=0,sources=2,files=[])))


def rebuild(folder):
    runner = folder.parent/'k7-live.mjs'
    check(not folder.is_symlink() and not runner.is_symlink() and digest(runner) == RUNNER, 'runner')
    for name, value in SOURCES_SHA.items():
        check(not (folder/name).is_symlink() and digest(folder/name) == value, 'evidence binding')
    check((folder/'dry.jsonl').read_bytes() == dry_bytes(), 'dry run')
    header, *events = map(json.loads, (folder/'tasks.jsonl').read_bytes().splitlines())
    check(header == dict(mode='tasks', anchor=ANCHOR), 'anchor')
    return inspect(events, json.loads((folder/'disk.json').read_bytes()))


def audit_csv(data):
    buf = StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    r = data['interrupted']
    writer.writerow('ordinal p arm step bytes attemptMs sdkMs http terminal total usdE7 status'.split())
    writer.writerow([0,*r['cell'],0,r['bytes'],*r['timesMs'][2:4],None,None,None,None,'unknown_error'])
    return buf.getvalue().encode()


def verify(folder=None):
    raw = PUBLIC.read_bytes()
    d = json.loads(raw)
    check(compact(packet(d['interrupted']['timesMs'])) == compact(d), 'public arithmetic')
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
    print('saved' if folder else 'public interrupted prefix', d['decision'],
          '1 attempted, usage unknown, 1 open directory, no submission or comparison')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
