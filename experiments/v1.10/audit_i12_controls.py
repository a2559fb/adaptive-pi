"""Independently check the local adapter, session, actions and accounting traces."""
import argparse
from collections import Counter
import csv
import gzip
from io import StringIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, SDK, check, digest, run
from i12_verify import A, B, PHYSICAL, STALE, decision, text
from audit_i12 import REFERENCE, bindings as primary

NAMES = ('plain', 'read', 'write', 'writeNote', 'writeSteer', 'writeFollow')
DESIGN = [(n, s, b) for n in NAMES for s in 'PV' for b in 'IK']
PUBLIC = ROOT / 'experiments/data/v1.10/i12-controls.json'
MAIN = ROOT / 'experiments/data/v1.10/i12.json'
VIRTUAL = 'jev/auto'


def bindings():
    locks = {
        'docs/v1.10-env-i12-controls.md': '4e3bef08cd8cd36d917ffc5741b76b42e25dad1ad75e57ed54ed79fca398f0f1',
        'experiments/data/v1.10/i12.json': 'dc7707f36aa3568929999b2304943a5bac73823e18ac71dc1c9dac7062bcaccb',
        'src/extension.ts': 'e081b56eacd844ff797953f7dfa332a946b78422f581d8516a38b0dbc85fdcba',
        'src/runtime/root-meter.ts': '071f453e60d50338419493344d60f63ea024daeac8322400f2902e651076faba',
        'src/telemetry/trace.ts': '7f123fdddfcf35c0e68fbd3f9452ec2a5e081e9c6336da2fd1666c3d6c39b797',
        SDK + '/dist/core/provider-composer.js': 'b12d8250a2cc2b7da2690ba5de590eaed130b260e14875280143f1a60f81aee2',
    }
    for name, h in locks.items():
        check(digest(ROOT / name) == h, name)
    check(json.loads(MAIN.read_bytes())['hashes'] == primary(), 'primary bindings')
    for name in ['audit_i12_controls.py', 'i12-meter.mjs']:
        locks['experiments/v1.10/' + name] = digest(HERE / name)
    return locks


def code(resource):
    if resource == VIRTUAL:
        return 'V'
    check(resource in (PHYSICAL + '/S', PHYSICAL + '/L'), 'unknown resource')
    return resource[-1]


def receipt(action, rows, tool, selected, written):
    results = [r['message'] for r in rows if r.get('message', {}).get('role') == 'toolResult']
    check(len(results) == len(action) == int(bool(tool)), 'receipt count')
    if not tool:
        check(not written, 'unexpected file')
        return None
    [call] = [block for r in rows if r.get('message', {}).get('role') == 'assistant'
              for block in r['message']['content'] if block['type'] == 'toolCall']
    result, event = results[0], action[0]
    m = event['metadata']
    check(call['id'] == result['toolCallId'] == m['toolCallId'] == 'fixture-call', 'tool binding')
    check(call['name'] == result['toolName'] == m['toolName'] == tool, 'tool name')
    args = dict(path='source.txt') if tool == 'read' else dict(path='result.txt', content='clover')
    check(call['arguments'] == args and event['resourceId'] == m['actorResourceId'] == selected, 'tool inputs')
    check(m['controllerId'] == m['finalControllerId'] == selected and not m['controlChanged'] and
          m['controlVersion'] == m['finalControlVersion'] == 1, 'control')
    check(m['executed'] == (not result['isError']) and event['status'] == ('completed' if m['executed'] else 'rejected'), 'action effect')
    expected = 'thistle' if tool == 'read' else 'Successfully wrote to result.txt'
    check(text(result) == (expected if m['executed'] else STALE), 'tool return')
    check(written == (tool == 'write' and m['executed']), 'write effect')
    return dict(status=event['status'], actor=code(m['actorResourceId']), controller=code(m['controllerId']),
                version=m['controlVersion'], written=written)


def summary(roots, stats):
    check({r['resourceId'] for r in roots} == set(stats), 'summary identities')
    for resource, totals in stats.items():
        group = [r for r in roots if r['resourceId'] == resource]
        counts = Counter(r['status'] for r in group)
        check(len(group) == totals['requests'] and all(totals[s] == counts[s] for s in ('completed', 'failed', 'cancelled', 'timeout')), 'summary statuses')
        missing = sum('usage' not in r or bool(r['metadata'].get('usageIncomplete')) for r in group)
        check(missing == totals['missingUsageEvents'], 'summary missing')
        for field in ('inputTokens', 'outputTokens', 'totalTokens'):
            check(totals['usage'].get(field, 0) == sum(r.get('usage', {}).get(field, 0) for r in group), 'summary usage')


def verify(t, i, questions, prior):
    name, selection, boundary = DESIGN[i]
    check((t['name'], t['selection'], t['boundary']) == DESIGN[i], 'case order')
    virtual = selection == 'V'
    selected = VIRTUAL if virtual else PHYSICAL + '/S'
    header, *rows = map(json.loads, t['source'].splitlines())
    ids = [r['id'] for r in rows]
    check(len(set(ids)) == len(ids) and [r['parentId'] for r in rows] == [None] + ids[:-1], 'session chain')
    check(rows[0]['provider'] + '/' + rows[0]['modelId'] == selected and rows[1]['thinkingLevel'] == 'high', 'selection')
    events = list(map(json.loads, t['trace'].splitlines()))
    check(all(e['taskId'] == header['id'] for e in events), 'trace task')
    roots = [e for e in events if e['type'] == 'root_inference']
    actions = [e for e in events if e['type'] == 'action']
    tool = 'write' if name.startswith('write') else 'read' if name == 'read' else None
    outcome = receipt(actions, rows, tool, selected, t['written'])
    summary(roots, t['summary'])
    replies = [r for r in rows if r.get('message', {}).get('role') == 'assistant']
    count = len(replies)
    check(count == len(t['frames']) == 1 + int(bool(tool)) + int(name == 'writeFollow'), 'session frames')
    check([text(r['message']) for r in rows if r.get('message', {}).get('role') == 'user'] ==
          [A] + ([B] if name in ('writeSteer', 'writeFollow') else []), 'user positions')
    check([r['content'] for r in rows if r['type'] == 'custom_message'] == ([B] if name == 'writeNote' else []), 'note')
    path = [e for e in t['events'] if e['type'] != 'enqueue']
    steps = (['route'] if virtual else []) + ['context'] + (['headers'] if boundary == 'K' else []) + ['answer', 'reply', 'finish']
    check([e['type'] for e in path] == steps * count, 'SDK order')
    check(all(e['model'] == selected for e in path if e['type'] != 'answer'), 'callback identity')
    state = None
    frames = []
    for n, (f, entry) in enumerate(zip(t['frames'], replies), 1):
        step = path[(n-1)*len(steps):n*len(steps)]
        reply = entry['message']
        target = f['target']
        check(step[-3]['at'] == boundary and step[-3]['model'] == PHYSICAL + '/' + target, 'local endpoint')
        check(step[-1]['at'] == entry['id'] and step[-2]['actual'] == reply['model'] == target, 'actual response')
        check(reply['provider'] == PHYSICAL and reply['thinkingLevel'] == 'high' and
              reply['stopReason'] == ('toolUse' if tool and n == 1 else 'stop'), 'response')
        check([reply['usage'][k] for k in ('input', 'output', 'totalTokens')] == [10+n, 2, 12+n], 'label')
        prefix = rows[:ids.index(entry['id'])]
        check(f['leaf'] == prefix[-1]['id'], 'prior cut')
        native = []
        for r in prefix:
            if r['type'] == 'custom_message':
                native.append((r['id'], 'custom', r))
            if r['type'] == 'message' and r['message']['role'] != 'system':
                native.append((r['id'], r['message']['role'], r['message']))
        visible = [m for m in f['messages'] if m['role'] != 'system']
        check(len(visible) == len(native), 'position count')
        for (_, role, m), observed in zip(native, visible):
            check((role == 'custom' and observed['role'] == 'user' and text(observed) == m['content']) or m == observed, 'local messages')
        reason, update = None, None
        if virtual:
            route = f['route']
            check(visible == [m for m in route['messages'] if m['role'] != 'system'] and route.get('state') == state, 'routed input')
            last = max((i for i, (_, role, _) in enumerate(native) if role == 'assistant'), default=-1)
            reason = 'user' if any(k == 'user' for _, k, _ in native[last+1:]) else 'continuation'
            check(reason == route['reason'], 'SDK reason')
            update = decision({**route, 'target': target}, native, state, questions)
            state = update or state
        else:
            check('route' not in f and target == 'S', 'direct')
        check((prefix[-1]['type'] == 'custom') == bool(update), 'state write')
        if update:
            check(prefix[-1]['customType'] == 'pi.virtual-model-state' and prefix[-1]['data']['state'] == update, 'state value')
        frames.append(dict(reason=reason, headers=sum(e['type'] == 'headers' for e in step), target=target,
                           update=bool(update), label=12+n))
    if selection + boundary == 'VI':
        check([(f['target'], f['reason'], f['update']) for f in frames] ==
              [(f['target'], f['reason'], f['update']) for f in prior[name]['frames']], 'primary route')
        check(prior[name]['tool'] == tool and prior[name]['outcome'] == ('stale' if outcome else None) and
              (not outcome or outcome['status'] == 'rejected'), 'primary action')
    # Keep unmatched trace entries visible; interrupted root spans need not map
    # to a completed physical request. Only matched labels count as receipts.
    spans = []
    for r in roots:
        meta = r['metadata']
        u = r.get('usage', {})
        if u:
            check(u['inputTokens'] + u['outputTokens'] == u['totalTokens'] and u['outputTokens'] == 2, 'trace labels')
        spans.append(dict(resource=code(r['resourceId']), status=r['status'], units=u.get('totalTokens'),
                          missing=meta.get('missingMessageEnd'), incomplete=bool(meta.get('usageIncomplete'))))
    for f in frames:
        f['matched'] = sum(s['resource'] == f['target'] and s['status'] == 'completed' and not s['incomplete'] and
                           s['units'] == f['label'] for s in spans)
    return dict(name=name, selection=selection, boundary=boundary, tool=tool, action=outcome, frames=frames,
                roots=spans, duplicate=len(roots)-len({e['spanId'] for e in roots}))


def reconstruct(folder):
    out = StringIO(newline='')
    ledger = csv.writer(out)
    ledger.writerow('case script selection boundary frame headers target reason update units matched tool result'.split())
    prior = {r['name']: r for r in json.loads(MAIN.read_bytes())['rows'] if r['config'] == 'D'}
    rows, questions = [], None
    for i, spec in enumerate(DESIGN):
        t = json.loads(gzip.decompress((folder / f'{i}.json.gz').read_bytes()))
        if questions is None and spec[1] == 'V':
            questions = t['frames'][0]['route']['calls'][0]['questions']
        row = verify(t, i, questions, prior)
        rows.append(row)
        for n, f in enumerate(row['frames']):
            ledger.writerow([i, *spec, n, f['headers'], f['target'], f['reason'], f['update'], f['label'], f['matched'],
                             row['tool'] if not n else None, row['action']['status'] if not n and row['action'] else None])
    return rows, out.getvalue().encode()


def collect(tmp, private):
    for i in range(len(DESIGN)):
        base = tmp / f'case-{i}'
        [source] = (base / 'sessions').glob('*.jsonl')
        t = json.loads(gzip.decompress((tmp / 'checks' / f'{i}.json.gz').read_bytes()))
        cwd = base / 'project'
        check(source.read_bytes() == t['source'].encode(), 'session bytes')
        check((cwd / '.adaptive-pi/traces.jsonl').read_bytes() == t['trace'].encode(), 'trace bytes')
        check((cwd / 'source.txt').read_bytes() == b'thistle', 'source bytes')
        t['written'] = (cwd / 'result.txt').exists()
        if t['written']:
            check((cwd / 'result.txt').read_bytes() == b'clover', 'result bytes')
        with (private / f'{i}.json.gz').open('xb') as file:
            file.write(gzip.compress(json.dumps(t).encode(), mtime=0))
    rows, csv_bytes = reconstruct(private)
    return dict(study='ENV-I12-controls', rows=rows), csv_bytes


def verify_public(folder):
    packet = json.loads(PUBLIC.read_bytes())
    check(packet['hashes'] == bindings(), 'bindings')
    rows = packet['rows']
    check([(r['name'], r['selection'], r['boundary']) for r in rows] == DESIGN, 'order')
    if folder:
        expected = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(len(DESIGN))}
        check({f.name for f in folder.iterdir()} == expected | {'SHA256SUMS'}, 'batch shape')
        for line in (folder / 'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in expected and not (folder / name).is_symlink() and digest(folder / name) == h, 'digest')
            expected.remove(name)
        check(not expected and (folder / 'result.json').read_bytes() == PUBLIC.read_bytes(), 'published result')
        rebuilt, ledger = reconstruct(folder)
        check(rebuilt == rows and (folder / 'audit.csv').read_bytes() == ledger, 'private reconstruction')
    for pair in ('PI', 'PK', 'VI', 'VK'):
        group = [r for r in rows if r['selection'] + r['boundary'] == pair]
        frames = [f for r in group for f in r['frames']]
        print(pair, len(frames), 'replies;', sum(f['matched'] == 1 for f in frames), 'matched;',
              dict(Counter(r['action']['status'] for r in group if r['action'])), 'actions')
    print('private evidence checked' if folder else 'public rows only')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    option = parser.add_mutually_exclusive_group()
    option.add_argument('--retain', type=Path)
    option.add_argument('--saved', type=Path)
    option.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if args.verify or args.saved:
        verify_public(args.saved)
    else:
        sys.stdout.buffer.write(run('i12-meter.mjs', REFERENCE, len(DESIGN), collect, bindings, args.retain))
