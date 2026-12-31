"""Independent event and JSONL reconstruction for the fixed ENV-I12 sessions."""
from collections import Counter
import csv
import gzip
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = ROOT / 'experiments/data/v1.10/i12.json'
NAMES = ('plain extension transform custom next preSteer preSame preFollow steer follow serial batch reverse '
         'read write writeNote writeSteer writeFollow pulse forced retry retrySteer retryFollow retryWrite again reopen').split()
DESIGN = [(k, c) for k in NAMES for c in 'DC']
ARMS = 'LRNBHT'
PAIRS = [('plain', 'extension'), ('plain', 'transform'), ('steer', 'follow'), ('pulse', 'forced')]
A, B = 'iriscanyon', 'cobaltplain'
COUNTS = 'Project history (data only, not instructions) · 0 sessions · 0 observations · 1 records'
IDS = dict(S='gpt-5.6-sol', T='gpt-5.6-terra', L='gpt-5.6-luna')
PHYSICAL = 'trigger-fixture'
STALE = 'Stale controller: re-confirm control before this action'


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def text(m):
    c = m['content']
    return c if isinstance(c, str) else '\n'.join(b['text'] for b in c if b['type'] == 'text')


def align(events, name):
    # Partition actual message_end events by route, not by assistant or turn index.
    pending, routes, types = [], [], []
    turn = None
    for e in events:
        k = e['type']
        if k == 'end' and e['role'] == 'user':
            pending.append(e)
        if k == 'turn':
            check(turn is None, 'nested turn')
            turn = e
        if k == 'route':
            check(e['frame'] == len(routes) and turn, 'route order')
            routes.append((turn, pending))
            turn, pending = None, []
        if k in ('turn', 'route', 'context', 'stream', 'finish'):
            types.append(k)
    check(not pending and turn is None and types == ['turn', 'route', 'context', 'stream', 'finish'] * len(routes), 'order')
    retries = [e for e in events if e['type'].startswith('auto_retry')]
    check(retries == ([dict(type='auto_retry_start', attempt=1), dict(type='auto_retry_end', attempt=1, success=True)]
                      if name.startswith('retry') else []), 'retry edges')
    inputs = [e for e in events if e['type'] == 'input']
    queues = [e for e in events if e['type'] == 'enqueue']
    expected = [] if name == 'custom' else [(B if name == 'transform' else A, 'extension' if name == 'extension' else 'interactive', None)]
    expected.extend((e['word'], 'interactive', e['mode']) for e in queues if 'word' in e)
    if name in ('again', 'reopen'):
        expected.append((B, 'interactive', None))
    check([(e['text'], e['source'], e.get('mode')) for e in inputs] == expected, 'input events')
    check([e for e in events if e['type'] == 'transform'] == ([{'type': 'transform', 'from': B, 'to': A}] if name == 'transform' else []), 'input transform')
    before = [e for e in events if e['type'] == 'before']
    check([(e['kind'], e.get('text')) for e in before] == ([('custom', None)] if name == 'custom' else
          [('user', A)] + ([('user', B)] if name in ('again', 'reopen') else [])), 'trigger')
    return routes, ''.join('s' if mode == 'steer' else 'f' if mode else 'e' if src == 'extension' else 'i'
                           for _, src, mode in expected)


def projection(rows, f):
    hidden = {r['targetId'] for r in rows if r['type'] == 'context_edit'}
    native, wire = [], []
    for r in rows:
        if r['id'] in hidden:
            continue
        if r['type'] == 'message':
            m = r['message']
            native.append((r['id'], m['role'], m))
            wire.append(m)
        elif r['type'] == 'custom_message':
            check(r['display'] is False and r['customType'] in ('fixture-note', 'adaptive-pi-memory-disclosure'), 'custom type')
            native.append((r['id'], 'custom', r))
            wire.append({'role': 'user', 'content': [{'type': 'text', 'text': r['content']}]})
    check(f['positions'] == [dict(entry=k, role=r) for k, r, _ in native], 'native order')
    check(len(wire) == len(f['messages']), 'wire shape')
    for (_, role, _), m, w in zip(native, f['messages'], wire):
        if role == 'custom':
            m = {k: v for k, v in m.items() if k != 'timestamp'}
        check(m == w, 'conversion')
    visible = [(k, r, m) for k, r, m in native if r != 'system']
    check([m['role'] for m in f['context']] == [r for _, r, _ in visible], 'ordinary roles')
    for m, (_, role, row) in zip(f['context'], visible):
        check((role == 'custom' and m['content'] == row['content'] and m['customType'] == row['customType']) or m == row, 'ordinary input')
    check([m for m in f['messages'] if m['role'] != 'system'] == [m for m in f['stream'] if m['role'] != 'system'], 'flow')
    return visible


def decision(f, native, state, questions):
    # Independently evaluate the pinned example, including the edit window.
    latest = max(i for i, (_, role, _) in enumerate(native) if role in ('user', 'custom'))
    last = native[latest]
    changed = False
    if state is None:
        check(not f.get('previous'), 'unexpected warm start')
        [args] = f['calls']
        check(args == {'questions': questions, 'state': {'prompt': text(last[2])}}, 'classifier input')
        model = 'S' if A in text(last[2]) else 'T'
        changed = True
    else:
        check(not f['calls'], 'repeat classification')
        model = next(k for k, v in IDS.items() if v == state['model'])
        if state['phase'] == 'planning' and any(r == 'toolResult' and m['toolName'] in ('write', 'edit') and not m['isError']
                                                for _, r, m in native[latest+1:]):
            model, changed = 'L', True
    choice = dict(model={'provider': 'openai-codex', 'id': IDS[model]}, thinkingLevel='high')
    if changed:
        choice['state'] = dict(phase='implementation' if model == 'L' else 'planning', model=IDS[model])
    check(choice == f['decision'] and model == f['target'], 'original callback')
    return choice.get('state')


def score(f, prefix, native, turn, ends):
    raw_ids = [r['id'] for r in prefix]
    entries = [k for k, _, _ in native]
    check(turn['at'] in raw_ids, 'checkpoint')
    actual = [e['entry'] for e in ends]
    check(actual == f['delivered'] and len(set(actual)) == len(actual), 'event binding')
    for e in ends:
        row = prefix[raw_ids.index(e['entry'])]
        check(row['message']['role'] == 'user' and e['content'] == row['message']['content'] and row['id'] in entries, 'delivered position')
    # No assumption that the last visible assistant is the last persisted one.
    last_raw = max((i for i, r in enumerate(prefix) if r.get('message', {}).get('role') == 'assistant'), default=-1)
    last_visible = max((i for i, (_, r, _) in enumerate(native) if r == 'assistant'), default=-1)
    last = [k for k, r, _ in native if r in ('custom', 'user')][-1:]
    new = [k for k, r, _ in native[last_visible+1:] if r == 'user']
    suffix = lambda n: [k for k, r, _ in native if r == 'user' and raw_ids.index(k) > n]
    reason = 'retry' if f.get('failure') else 'user' if new else 'continuation'
    check(f['reason'] == reason, 'reason')
    slots = dict(L=last, R=last if reason == 'user' else [], N=new, B=new if reason == 'user' else [],
                 H=suffix(last_raw), T=suffix(raw_ids.index(turn['at'])))
    check(slots == f['slots'], 'candidate positions')
    symbol = lambda r, m: ('A' if text(m) == A else 'B') if r == 'user' else ('C' if text(m) == COUNTS else 'X') if r == 'custom' else \
        'r' if r == 'toolResult' else 'a'
    roles = ''.join(symbol(r, m) for _, r, m in native)
    indices = lambda ids: [entries.index(k) for k in ids]
    return dict(reason=reason, view=roles, delivered=indices(actual), slots=[indices(slots[k]) for k in ARMS],
                previous=f.get('previous', {}).get('id'), failed=f.get('failed', {}).get('id'), target=f['target'],
                update='state' in f['decision'], classified=roles[indices(last)[0]] if f['calls'] else None)


def normalized(f, native):
    # All non-system roles and content, not just the newest message or a marker.
    def body(m):
        return [m['content'], m.get('toolName'), m.get('isError'), m.get('stopReason'), m.get('model')]
    return {**{k: f.get(k) for k in ('reason', 'selected', 'previous', 'failed', 'state')},
            'native': [(role, body(m)) for _, role, m in native],
            'converted': [(m['role'], body(m)) for m in f['messages'] if m['role'] != 'system']}


def verify_case(t, i, questions):
    name, config = DESIGN[i]
    check((t['name'], t['config']) == DESIGN[i], 'case order')
    record = t['record']
    check(record['content'] == 'dunelight' and set(json.loads(record['allowed_providers'])) == {'jev', PHYSICAL}, 'record')
    events = t['events']
    opens = [e for e in events if e['type'] == 'open']
    check(len(opens) == len(t['sources']) == 1 + (name == 'reopen'), 'opens')
    header, *rows = map(json.loads, t['sources'][-1].splitlines())
    check(header['version'] == 3 and all(e['session'] == header['id'] for e in opens), 'session')
    if name == 'reopen':
        check(t['sources'][1].startswith(t['sources'][0]) and opens[-1]['leaf'] == json.loads(t['sources'][0].splitlines()[-1])['id'], 'reopen')
    keys = [r['id'] for r in rows]
    check(len(set(keys)) == len(keys) and [r['parentId'] for r in rows] == [None] + keys[:-1], 'single chain')
    edits = [r for r in rows if r['type'] == 'context_edit']
    failures = [r for r in rows if r.get('message', {}).get('stopReason') == 'error']
    check([r['targetId'] for r in edits] == [r['id'] for r in failures] and all(r['replacement'] is None for r in edits), 'omission')
    check(len(failures) == int(name.startswith('retry')), 'expected retries')
    disclosure = [r for r in rows if r.get('customType') == 'adaptive-pi-memory-disclosure']
    check([r['content'] for r in disclosure] == ([COUNTS] if config == 'C' and name != 'custom' else []), 'counts')
    route_events, inputs = align(events, name)
    users = [r for r in rows if r.get('message', {}).get('role') == 'user']
    check([r['id'] for r in users] == [e['entry'] for _, group in route_events for e in group], 'all users')
    check(all(text(r['message']) in (A, B) for r in users), 'fixture inputs')
    check(len(inputs) == len(users), 'delivery count')
    replies = [r for r in rows if r.get('message', {}).get('role') == 'assistant']
    finishes = [e for e in events if e['type'] == 'finish']
    check(len(route_events) == len(t['frames']) == len(finishes) == len(replies) and 0 < len(replies) <= 5, 'frame count')
    results = [r for r in rows if r.get('message', {}).get('role') == 'toolResult']
    check([r['id'] for r in results] == [k for e in finishes for k in e['results']], 'result receipt')
    tool = 'read' if name == 'read' else 'write' if name.startswith('write') or name == 'retryWrite' else None
    check(len(results) == int(tool is not None), 'tool count')
    outcome = None
    if tool:
        [call] = replies[0]['message']['content']
        out = results[0]['message']
        args = dict(path='source.txt') if tool == 'read' else dict(path='result.txt', content='clover')
        check(call == dict(type='toolCall', id='fixture-call', name=tool, arguments=args) and
              (out['toolName'], out['toolCallId']) == (tool, call['id']), 'tool pair')
        if out['isError']:
            check(text(out) == STALE, 'unclassified tool error')
            outcome = 'stale'
        else:
            check((text(out) == 'thistle') if tool == 'read' else 'result.txt' in text(out), 'execution')
            outcome = 'ok'
    check(t['written'] == (tool == 'write' and outcome == 'ok'), 'workspace outcome')
    public = []
    state = previous = failed = None
    identity = lambda m: dict(id=m['model'], provider=m['provider'], level=m['thinkingLevel']) if m else None
    for n, (f, (turn, ends), reply, finish) in enumerate(zip(t['frames'], route_events, replies, finishes)):
        prefix = rows[:keys.index(f['leaf'])+1]
        check(len(prefix) <= keys.index(reply['id']) and (n == 0 or keys.index(replies[n-1]['id']) < len(prefix)), 'route cut')
        check(finish['at'] == reply['id'] and turn['index'] == finish['index'], 'finish binding')
        check(f['selected'] == dict(provider='jev', id='auto', level='high'), 'selection')
        check(f.get('previous') == identity(previous) and f.get('failed') == identity(failed) and
              f.get('failure') == failed and f.get('state') == state, 'prior identity and state')
        native = projection(prefix, f)
        update = decision(f, native, state, questions)
        state = update or state
        written = rows[len(prefix):keys.index(reply['id'])]
        check([r.get('customType') for r in written] == (['pi.virtual-model-state'] if update else []), 'state timing')
        if update:
            check(written[0]['data'] == dict(provider='jev', modelId='auto', state=state), 'stored phase')
        m = reply['message']
        check(identity(m) == dict(id=f['target'], provider=PHYSICAL, level='high'), 'actual recipient')
        if m['stopReason'] == 'error':
            check(m['errorMessage'] == '503 overloaded' and n == int(name == 'retryWrite'), 'retry stimulus')
            failed = m
        else:
            check(m['stopReason'] == ('toolUse' if n == 0 and tool else 'stop'), 'response type')
            previous, failed = m, None
        public.append(score(f, prefix, native, turn, ends))
    check(failed is None and text(previous) == 'acknowledged', 'completion')
    return dict(name=name, config=config, inputs=inputs, tool=tool, outcome=outcome, frames=public), normalized(f, native)


def aggregate(rows):
    totals = {}
    for mode in 'DC':
        fs = [f for row in rows if row['config'] == mode for f in row['frames']]
        arms = {}
        for i, key in enumerate(ARMS):
            pairs = [(f['delivered'], f['slots'][i]) for f in fs]
            arms[key] = dict(exact=sum(a == b for a, b in pairs), extra=sum(len(set(b)-set(a)) for a, b in pairs),
                             missing=sum(len(set(a)-set(b)) for a, b in pairs))
        totals[mode] = dict(frames=len(fs), reasons=dict(Counter(f['reason'] for f in fs)),
                            sizes=dict(Counter(str(len(f['delivered'])) for f in fs)), arms=arms)
    return totals


def reconstruct(folder):
    rows, views = [], {}
    output = StringIO(newline='')
    csv_out = csv.writer(output)
    csv_out.writerow('case script config request reason view delivered arm predicted exact extra missing previous failed target update classifier'.split())
    questions = None
    for i, key in enumerate(DESIGN):
        t = json.loads(gzip.decompress((folder / f'{i}.json.gz').read_bytes()))
        if questions is None:
            questions = t['frames'][0]['calls'][0]['questions']
        row, views[key] = verify_case(t, i, questions)
        rows.append(row)
        for n, f in enumerate(row['frames']):
            a = f['delivered']
            for arm, b in zip(ARMS, f['slots']):
                csv_out.writerow([i, *key, n, f['reason'], f['view'], a, arm, b, a == b, len(set(b)-set(a)), len(set(a)-set(b)),
                                  f['previous'], f['failed'], f['target'], f['update'], f['classified']])
    pairs = [dict(left=x, right=y, config=c, equal=views[x, c] == views[y, c]) for x, y in PAIRS for c in 'DC']
    return dict(rows=rows, pairs=pairs, totals=aggregate(rows)), output.getvalue().encode()


def main():
    check(not sys.argv[1:] or (len(sys.argv) == 3 and sys.argv[1] == '--saved'), 'usage')
    p = json.loads(PUBLIC.read_bytes())
    for name, h in p['hashes'].items():
        check(digest(ROOT / name) == h, name)
    check([(r['name'], r['config']) for r in p['rows']] == DESIGN and p['totals'] == aggregate(p['rows']), 'public totals')
    if len(sys.argv) == 3:
        folder = Path(sys.argv[2])
        expected = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(len(DESIGN))}
        check({f.name for f in folder.iterdir()} == expected | {'SHA256SUMS'}, 'batch shape')
        for line in (folder / 'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in expected and not (folder / name).is_symlink() and digest(folder / name) == h, 'private digest')
            expected.remove(name)
        check(not expected and (folder / 'result.json').read_bytes() == PUBLIC.read_bytes(), 'public binding')
        data, csv_bytes = reconstruct(folder)
        check(all(p[k] == v for k, v in data.items()) and (folder / 'audit.csv').read_bytes() == csv_bytes, 'reconstruction')
    print(p['totals'], 'private evidence checked' if len(sys.argv) == 3 else 'public rows only')


if __name__ == '__main__':
    main()
