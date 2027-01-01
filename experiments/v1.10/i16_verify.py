"""ENV-I16 read-only audit. No online mode. Reconstruct inputs, actions, evaluation and costs."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i16_oracle import (CODES, FIX, HERE, MODEL, ROOT, check, compact, digest, executable_control, execute,
                        expand, fixture, read, schedule, shape)

REFERENCE = 'fccbed047669701b8530d1d33b4ce5873f7fec1c'
PUBLIC = ROOT/'experiments/data/v1.10/i16.json'
RUNNER = 'e0ca217dc3d486e348dcbecaa3dbb9e417e9fdaa12d8329d7603b9f9efcd35ae'
DRY = '8479db289fff949696cde0bd81ce3d042cd49cb1994c424e93a8a9a8404221e2'
TRACES = {'dry.jsonl': DRY, 'native.jsonl': '4b079c27002f7ea6f58463182a34ca18f136b72e758efc9623d8e75254325216',
          'tasks.jsonl': '6caf5d711451ba893e16febdcbf7fb8f08c863a61e8640c3d0f44d242b10139d'}
RATES = dict(input=2, output=10, cacheRead=0.2, cacheWrite=2)
GATE = dict(p=0, place='G', arm='S')
GATE_PRIOR = [[['history']]]


def bindings():
    items = {
        'docs/v1.10-env-i16-plan.md': '8de61d7b57ddfac4d9d8e8b018507e5a9fdb888c299dabbc2b03590164bbb185',
        'experiments/v1.10/i16-cases.json': '75eeab23238d70d280b02cf0bfc1743174baa2ca224aeff4db90e89e8db9adcc',
        'experiments/v1.10/i16-project.mjs': 'ed573f07e132be6d927241aec96f9f31336a0068db211c60af92c0d47a234fdb',
        'experiments/v1.10/i16-flight.mjs': 'af4469f82158fcd22b994115da192bc79519f4dd9e83c365a88445f9ac632796',
        'experiments/v1.10/i16-run.mjs': 'c5376f22d624366e6bd257e076f22de53f5da21d973da4b63dc4805518dddb11',
        'experiments/v1.10/i16-sim.mjs': 'e6e3673529a129b7676efa137cd12090a33b3ca1eabeea075c0552e9cc8406a6',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js': '14abe6fe44bc6b40268c44c6d7372ae46bb23662db95be8b28d3d0cb905636dd',
        'node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js': 'b3a84cba157b7284d56ecf1b32d5204076d93e41668a7f05a747d069bbff9e43',
        'node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js': 'e1fda34a4e82e1062442b7bda82d8cf7d443cbf4a8a05d5d7a1b7bfa3111f0f5',
        'node_modules/openai/client.mjs': '7cffd2a437dc1edac10bfec9118ca879848afbddc06e33d428ebf326cdd9f537',
    }
    fingerprint = sha256(compact(items).encode()).hexdigest()
    items.update({
        'docs/v1.10-plan.md': 'd83b6be832b809c7afd97c9f308318594aecfcd1851d00e10dd436af990cd598',
        'experiments/data/v1.10/i15-live.json': 'c3a34e5c8ca33b426808fe413012880aadb5a22b965d88fda8330c43b1796bb0',
        'experiments/v1.10/i16_oracle.py': '8bfcffae1a08c6c4bba64f36c457a6a2e3979d3e3b2feebbeccbdcb2a2011f92',
        'experiments/v1.10/i16-check.mjs': '462abb322a17484dd7876d48d8376c10123951bd334f9a8e72c1102ef3443705',
        'experiments/v1.10/i16_verify.py': digest(Path(__file__)),
    })
    for name, value in items.items():
        check(digest(ROOT/name) == value, name)
    return items, dict(runner=RUNNER, rates=RATES, locks=fingerprint)


def header(mode):
    return dict(mode=mode, anchor=bindings()[1], protocol='native')


def preflight():
    rows = [header('dry')]
    for protocol in ('native', 'snapshot'):
        cell = dict(GATE, p=int(protocol == 'snapshot'))
        rows.append(dict(protocol=protocol, gate=True, shapes=[shape(cell, protocol, GATE_PRIOR)]))
        shapes = []
        for cell in schedule():
            batch = [['files'], ['history', 'outputs']] if cell['arm'] == 'S' else [['all']]
            shapes.extend(shape(cell, protocol, prior) for prior in ([], [batch], [batch, [['history']]]))
        rows.append(dict(protocol=protocol, gate=False, shapes=shapes))
    rows.append({'passed': True})
    raw = ''.join(compact(r)+'\n' for r in rows).encode()
    check(sha256(raw).hexdigest() == DRY, '170 offline shapes')
    return raw


def counters(vector):
    i, o, read_, write, total, reasoning = vector
    check(all(type(n) is int and n >= 0 for n in (i, o, read_, total)) and
          all(n is None or (type(n) is int and n >= 0) for n in (write, reasoning)) and
          (reasoning or 0) <= o <= 512 and read_+(write or 0) <= i <= 4096 and total == i+o > 0, 'terminal fields')
    price = 20*i+100*o-18*read_  # ten-millionths of USD, integer arithmetic
    check(0 <= price <= 133120, 'price')
    return dict(input=i, output=o, cacheRead=read_, total=total, nonCached=total-read_, usdE7=price)


def config(cell, ordinals):
    choices = fixture(cell)['choices']
    check(len(choices) == len(ordinals), 'configuration length')
    values = {}
    for (k, allowed), n in zip(choices.items(), ordinals, strict=True):
        check(type(n) is int and 0 <= n < len(allowed), 'configuration code')
        values[k] = allowed[n]
    return values


def decode(calls):
    check(type(calls) is list and 0 < len(calls) <= 3, 'tool count')
    names = {v: k for k, v in CODES.items()}
    return [[names[c] for c in s] for s in calls]


def check_row(cell, r, gate=False):
    check([cell['p'], cell['place'], cell['arm']] == r['cell'] and 1 <= len(r['frames']) <= (1 if gate else 4), 'cell')
    prior = list(GATE_PRIOR) if gate else []
    measures = Counter()
    for j, a in enumerate(r['frames']):
        check(shape(cell, 'native', prior)['bytes'] == a['bytes'], 'encoded bytes')
        check(type(a['ms']) is int and 0 <= a['ms'] <= 30001, 'frame time')
        measures.update(counters(a['usage']))
        measures['wireBytes'] += a['bytes']
        if j < len(r['frames'])-1:
            batch = decode(a['calls'])
            values = [read(cell, calls) for calls in batch]
            measures['calls'] += len(values)
            measures['objectReads'] += sum(map(len, values))
            measures['returnedBytes'] += sum(len(compact(v).encode()) for v in values)
            prior.append(batch)
        else:
            check(not a['calls'], 'only a final answer at the last verified boundary')
    check(sum(x['ms'] for x in r['frames']) <= r['ms'] <= 120000, 'cell time')
    measures.update(dict(ms=r['ms'], requests=len(r['frames']), firstBytes=r['frames'][0]['bytes']))
    if gate:
        check(r['outcome'] == 'gate' and r['passed'], 'gate')
        return measures
    choice = r['choice']
    check(r['outcome'] == ('invalid' if choice is None else 'config'), 'answer type')
    ok = choice is not None and execute(cell['p'], config(cell, choice)) == fixture(cell)['accept']
    check(ok is r['passed'], 'independent execution')
    measures.update(dict(cells=1, passed=int(ok), invalid=int(choice is None), rework=int(not ok)))
    return measures


def summarize(rows):
    check(len(rows) == 28, 'incomplete design')
    stats = [check_row(cell, row) for cell, row in zip(schedule(), rows, strict=True)]
    check(sum(s['usdE7'] for s in stats) <= 3500000 and sum(s['requests'] for s in stats) <= 112, 'batch budget')

    def totals(arm, place=None, omit=None):
        total = Counter()
        for row, s in zip(rows, stats, strict=True):
            p, x, k = row['cell']
            if k == arm and (not place or x == place) and p != omit:
                total.update(s)
        return dict(total)

    results = {tuple(r['cell']): r['passed'] for r in rows}
    gain, loss = [], []
    for (p, place, arm), ok in results.items():
        if arm != 'S' or ok == results[p, place, 'U']:
            continue
        (loss if ok else gain).append([p, place])
    move = {a: [[p, int(results[p, 'M', a])-int(results[p, 'F', a])] for p in range(6)] for a in 'SU'}
    sizes = {a: totals(a) for a in 'SU'}
    deltas = [totals('U', omit=p)['nonCached']-totals('S', omit=p)['nonCached'] for p in range(8)]
    s, u = sizes['S'], sizes['U']
    quality = len(gain)-len(loss) >= 2 and len({p for p, _ in gain}) >= 2 and 100*u['nonCached'] <= 105*s['nonCached']
    economy = u['passed'] >= s['passed'] and 10*u['nonCached'] <= 9*s['nonCached'] and max(deltas) <= 0
    time_ok = 10*u['ms'] <= 11*s['ms']
    return dict(arms=sizes, byPlace={x: {a: totals(a, place=x) for a in 'SU'} for x in 'FMC'},
                gain=gain, loss=loss, movedMinusFile=move, omitOneNonCachedDelta=deltas,
                quality=quality, economy=economy, timeWithinLimit=time_ok,
                decision='REPLICATE' if not loss and time_ok and (quality or economy) else 'KEEP_SOURCE_SELECTION')


def inspect(events, gate=False):
    """Match append-only events within the actual run, before constructing the publication."""
    pos = ordinal = cost = clock = 0
    rows = []
    cells = [GATE] if gate else schedule()
    for index, cell in enumerate(cells):
        prior = list(GATE_PRIOR) if gate else []
        frames = []
        step = 0

        def take(kind):
            nonlocal pos, clock
            e = events[pos]
            pos += 1
            check((e['index'], e['step'], e['event']) == (index, step, kind) and
                  type(e['ms']) is int and clock <= e['ms'] <= (32000 if gate else 720000), 'ordered '+kind)
            clock = e['ms']
            return e

        while True:
            check(step < (1 if gate else 4), 'turn budget')
            start = take('start')
            check(start['ordinal'] == ordinal and start['cell'] == cell and cost+133120 <= (133120 if gate else 3500000), 'admission')
            if step == 0:
                begin = clock
            attempt = take('attempt')
            check(shape(cell, 'native', prior) == {k: attempt[k] for k in ('bytes', 'hash')}, 'wire')
            check(take('http')['status'] == 200, 'http')
            end = take('terminal')
            check(end['check'] == 'valid' and end['identity'] and end['disposition'] == end['kind'] == 'completed', 'terminal')
            i, o, read_, write, total, reason = end['vector']
            measured = counters(end['vector'])
            sdk = take('sdk')
            check(sdk['identity'] and sdk['vector'] == [i-read_-(write or 0), o, read_, write or 0, total, reason or 0], 'SDK')
            settled = take('settled')
            cost += measured['usdE7']
            check(abs(10*settled['micro']-measured['usdE7']) < 1e-5 and settled['nonCached'] == measured['nonCached'], 'settlement')
            action = take('action')
            ordinal += 1
            frame = dict(bytes=attempt['bytes'], usage=end['vector'], ms=clock-start['ms'], calls=[])
            frames.append(frame)
            if action['kind'] != 'read':
                check(sdk['stop'] == 'stop' and action['kind'] in ('config', 'invalid'), 'answer')
                break
            batch = action['batch']
            check(sdk['stop'] == 'toolUse' and len(batch) in (1, 2, 3), 'tool stop')
            reads = take('reads')['reads']
            for args, rec in zip(batch, reads, strict=True):
                obj = read(cell, args)
                check(rec == dict(objects=len(obj), bytes=len(compact(obj).encode())), 'read material')
                frame['calls'].append(''.join(CODES[x] for x in args))
            prior.append(batch)
            step += 1
        check(take('finish')['outcome'] == action['kind'], 'final action')
        row = dict(cell=list(cell.values()), ms=clock-begin, frames=frames)
        if gate:
            check(action['config'] == FIX['gates'][0]['expect'], 'gate result')
            row.update(outcome='gate', passed=True)
        else:
            answer = action.get('config')
            if action['kind'] == 'invalid':
                check(answer is None, 'invalid config')
                row.update(choice=None, outcome='invalid', passed=False)
            else:
                f = fixture(cell)
                ok = execute(cell['p'], answer) == f['accept']
                row.update(choice=[options.index(answer[k]) for k, options in f['choices'].items()], outcome='config', passed=ok)
        check_row(cell, row, gate)
        rows.append(row)
    stop = take('stop')
    check(stop['disposition'] == 'complete' and pos == len(events) and stop['requests'] == ordinal and
          abs(stop['micro']*10-cost) < 1e-5, 'completion')
    return rows, clock


def rebuild(folder):
    check(not folder.is_symlink() and not (folder.parent/'i16-run.mjs').is_symlink() and
          digest(folder.parent/'i16-run.mjs') == RUNNER, 'recording program')
    for name, h in TRACES.items():
        check(not (folder/name).is_symlink() and digest(folder/name) == h, 'archive binding')
    check((folder/'dry.jsonl').read_bytes() == preflight(), 'preflight')
    audited = []
    for mode in ('native', 'tasks'):
        meta, *lines = map(json.loads, (folder/(mode+'.jsonl')).read_bytes().splitlines())
        check(meta == header(mode), 'metadata')
        audited.append(inspect(lines, mode == 'native'))
    ([gate], gate_ms), (rows, ms) = audited
    return dict(study='ENV-I16', reference=REFERENCE, hashes=bindings()[0], resource='Proxy/'+MODEL, effort='low',
                protocol='native', ratesPerMillion=RATES, offlineShapes=170, gate=gate, gateMs=gate_ms,
                elapsedMs=ms, provider_bill_verified=False, astra_requests=0, production_change=False,
                natural_tasks=0, projects=8, rows=rows, result=summarize(rows))


def ledger(packet):
    buf = StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    writer.writerow('trial p place arm passed step bytes input output cacheRead cacheWrite total reasoning usdE7 ms reads'.split())
    for n, row in enumerate([packet['gate'], *packet['rows']]):
        for j, f in enumerate(row['frames']):
            writer.writerow([n-1, *row['cell'], row['passed'], j, f['bytes'], *f['usage'],
                             counters(f['usage'])['usdE7'], f['ms'], ';'.join(f['calls'])])
    return buf.getvalue().encode()


def verify(folder):
    d = json.loads(PUBLIC.read_bytes())
    executable_control()
    preflight()
    check(d['hashes'] == bindings()[0] and d['reference'] == REFERENCE and d['protocol'] == 'native' and
          d['ratesPerMillion'] == RATES and d['resource'] == 'Proxy/'+MODEL and d['effort'] == 'low' and
          not (d['astra_requests'] or d['production_change'] or d['natural_tasks'] or d['provider_bill_verified']), 'public bindings')
    check_row(GATE, d['gate'], True)
    check(d['result'] == summarize(d['rows']) and sum(r['ms'] for r in d['rows']) <= d['elapsedMs'] <= 720000,
          'public decision')
    if folder:
        names = set(TRACES) | {'audit.csv', 'result.json'}
        check({p.name for p in folder.iterdir()} == names | {'SHA256SUMS'} and
              all(not p.is_symlink() and p.is_file() for p in folder.iterdir()), 'archive')
        for line in (folder/'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in names and digest(folder/name) == h, 'integrity')
            names.remove(name)
        check(not names and (folder/'result.json').read_bytes() == PUBLIC.read_bytes() and
              (folder/'audit.csv').read_bytes() == ledger(d) and rebuild(folder) == d, 'reconstruction')
    print('saved' if folder else 'public arithmetic', d['result']['decision'], d['result']['arms'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--saved', type=Path)
    verify(parser.parse_args().saved)
