"""Reconstruct the scripted origins, calls, states and scores without Pi."""
import csv
import gzip
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
CASES = ('plain complex absent near late blocks sameuser samecustom bash excluded compact branch warm retry denied '
         'planread edit write failure mixed reset overlay shell implementation retryedit direct').split()
ARMS = 'FZMAEUQG'
IDS = {'S': 'gpt-5.6-sol', 'T': 'gpt-5.6-terra', 'L': 'gpt-5.6-luna', 'H': 'claude-haiku-4-5', 'O': 'claude-sonnet-4-5'}
MARK, BASE = 'iriscanyon', 'cobaltplain'
TOOLS = {n: [('edit', False)] for n in ('edit', 'mixed', 'reset', 'overlay', 'shell', 'retryedit')}
TOOLS.update(write=[('write', False)], planread=[('read', False)], failure=[('edit', True)])
TOOLS['mixed'].append(('read', False))
POST = ('reset', 'overlay', 'shell')
ORIGIN = dict(samecustom='custom', bash='bashExecution', overlay='custom', shell='bashExecution',
              compact='compactionSummary', branch='branchSummary')


def check(ok, label):
    if not ok:
        raise ValueError(label)


def latest(name):
    if name == 'late':
        return 'z'*16000 + MARK
    if name == 'blocks':
        return BASE + '\n' + MARK
    if name in ('bash', 'shell'):
        return f'Ran `fixture`\n```\n{MARK}\n```'
    if name == 'compact':
        return 'The conversation history before this point was compacted into the following summary:\n\n<summary>\n' + MARK + '\n</summary>'
    if name == 'branch':
        return 'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n' + MARK + '</summary>'
    if name in ('plain', 'near', 'excluded') or name in TOOLS and name not in POST:
        return BASE
    return MARK


def reason(name):
    if name in ('retry', 'retryedit'):
        return 'retry'
    if name == 'direct':
        return 'direct'
    if name == 'compact' or name in TOOLS and name != 'reset':
        return 'continuation'
    return 'user'


def state(code):
    return {'phase': 'implementation' if code == 'L' else 'planning', 'model': IDS[code]} if code else None


def stored(name):
    return state('L' if name == 'implementation' else 'T') if CASES.index(name) >= 15 else None


def previous(name):
    if name == 'compact':
        return None
    return ['T' if name in TOOLS else 'S' if name == 'warm' else 'L', 'low']


def text(m):
    c = m['content']
    return c if isinstance(c, str) else '\n'.join(b['text'] for b in c if b['type'] == 'text')


def raw(f):
    name = f['name']
    header, *entries = map(json.loads, f['source'].splitlines())
    check(header['id'] == f['scope']['session'] and entries[-1]['id'] == f['scope']['leaf'], 'identity')
    by_id = {e['id']: e for e in entries}
    check(len(by_id) == len(entries), 'duplicate ID')
    branch = []
    e = entries[-1]
    while e:
        branch.append(e)
        check(len(branch) <= len(entries), 'branch')
        e = by_id[e['parentId']] if e['parentId'] else None
    expected = []
    stage = None
    for e in reversed(branch):
        if e['type'] == 'custom':
            check(e['customType'] == 'pi.virtual-model-state', 'phase type')
            stage = e['data']['state']
            continue
        if e['type'] == 'compaction':
            check(e['firstKeptEntryId'] == e['id'], 'self cut')
            expected.clear()
            role = 'compactionSummary'
        elif e['type'] == 'branch_summary':
            role = 'branchSummary'
        else:
            m = e['message']
            role = m['role']
            if role == 'bashExecution' and m['excludeFromContext']:
                continue
        expected.append({'entry': e['id'], 'role': role, 'index': len(expected)})
    check(stage == f.get('stored') == stored(name) and f['reason'] == reason(name), 'stored phase')
    check(expected == f['origins'] and len(expected) == len(f['messages']), 'aligned positions')
    for o, m in zip(expected, f['messages']):
        entry = by_id[o['entry']]
        if o['role'] in ('user', 'assistant', 'toolResult'):
            check(entry['message'] == m, 'original block')
        else:
            origin = entry.get('message', {})
            check(m['role'] == 'user' and MARK in [origin.get('output'), origin.get('content'), entry.get('summary')], 'wrapper')
    seq = f['messages']
    pos = max(i for i, m in enumerate(seq) if m['role'] == 'user')
    origin = expected[pos]
    check(text(seq[pos]) == latest(name) and origin['role'] == ORIGIN.get(name, 'user'), 'latest source')
    check((origin['entry'] in f['grants']) == (name not in ORIGIN and name != 'denied'), 'original permission')
    results = lambda ms: [(m['toolName'], m['isError']) for m in ms if m['role'] == 'toolResult']
    check(results(seq) == TOOLS.get(name, []) and results(seq[pos+1:]) == ([] if name in POST else results(seq)), 'tool window')
    prior = next((m for m in reversed(seq) if m['role'] == 'assistant'), None)
    if prior:
        code, level = previous(name)
        check(prior['model'] == IDS[code] and prior['thinkingLevel'] == level, 'last reply')
    else:
        check(previous(name) is None, 'no reply')
    check(('failed' in f) == (reason(name) == 'retry'), 'failure')
    if 'failed' in f:
        failed = f['failed']
        check(failed['model'] == IDS['O'] and failed['thinkingLevel'] == 'medium' and failed['errorMessage'] == 'rosefen', 'retry')


def expected(name, router, arm):
    prev = None if arm == 'Z' else previous(name)
    failure = ['O', 'medium'] if reason(name) == 'retry' else None
    j = router == 'J'
    prior = stored(name) if j else None
    initial = prior if reason(name) != 'direct' else None
    cold = j and initial is None and reason(name) != 'direct'
    classify = cold and name != 'absent' and (not prev or prev[0] not in ('S', 'T'))
    planning = j and initial is not None and initial['phase'] == 'planning'
    restricted = name in ORIGIN or name == 'denied'
    blocked = arm == 'G' and classify and restricted
    opened = arm in 'FAEU' or arm in 'QG' and (classify or planning)
    exposed = arm in 'FU' or arm in 'QG' and classify and not blocked
    full = latest(name)
    received = (full if arm == 'F' else full[:16000]) if exposed else ''
    prompt = received[:16000] if classify and not blocked else None
    metric = dict(opened=opened, text=exposed, units=len(received.encode('utf-16-le'))//2,
                  history=arm == 'F' and name != 'compact', tool=arm == 'F' and name in TOOLS,
                  error=arm in 'FZ' and bool(failure), classifier=int(prompt is not None), forbidden=bool(prompt) and restricted)
    access = dict(previous=prev, failed=failure)
    if initial:
        access['state'] = initial
    if metric['error']:
        access['failureText'] = 'rosefen'
    headers = []
    if opened and arm != 'F':
        if arm != 'A':
            headers.append('user')
        if arm == 'A' or name not in POST:
            headers.extend([k, error] for k, error in TOOLS.get(name, []))
    exposure = dict(opened=opened, headers=headers)
    if exposed:
        exposure['text'] = received
    decision = None
    if not blocked:
        change = None
        if not j:
            sticky = failure or prev
            model, level = sticky if reason(name) != 'user' and sticky else ('O', 'medium')
        else:
            level = 'high'
            if cold:
                model = 'S' if (prev and prev[0] == 'S') or MARK in (prompt or '') else 'T'
                change = state(model)
            elif planning:
                edited = any(k in ('edit', 'write') and not err for k, err in TOOLS.get(name, []))
                switch = edited and arm not in 'ZM' and (arm == 'A' or name not in POST)
                model = 'L' if switch else 'T'
                change = state(model) if switch else None
            else:
                model = 'L'
        decision = dict(model=model, level=level, update=change, effective=change or prior)
    return metric, decision, prompt, exposure, access


def verify(rows, folder=None, live=False):
    check([r['name'] for r in rows] == CASES, 'schedule')
    ledger = StringIO(newline='')
    writer = csv.writer(ledger)
    writer.writerow('index name reason origin router arm model level target state args blocked opened text units history tool error classifier forbidden'.split())
    totals = {(r, a): [0]*8 for r in 'JT' for a in ARMS}
    questions, pair = None, None
    for i, row in enumerate(rows):
        name = row['name']
        check(row['reason'] == reason(name) and row['origin'] == ORIGIN.get(name, 'user'), 'source')
        if folder:
            item = json.loads(gzip.decompress((folder / f'{i}.json.gz').read_bytes()))
            f = item['fixture']
            check(f['name'] == name, 'case')
            if live:
                [source] = (Path.cwd() / f'case-{i}').glob('*.jsonl')
                check(source.read_bytes() == f['source'].encode(), 'disk')
            raw(f)
            if name == 'sameuser':
                pair = f['messages']
            if name == 'samecustom':
                check(pair == f['messages'], 'converted pair')
        for router in 'JT':
            check(set(row[router]) == set(ARMS), 'arms')
            _, baseline, base_prompt, _, _ = expected(name, router, 'F')
            for arm in ARMS:
                metric, decision, prompt, exposure, access = expected(name, router, arm)
                if folder:
                    trace = item['traces'][router][arm]
                    check(trace['access'] == access and trace['exposure'] == exposure, 'observed access')
                    check(trace.get('decision') == decision and trace['metrics'] == metric, 'decision')
                    args = trace['classifications']
                    check(len(args) == metric['classifier'], 'call count')
                    if args:
                        if questions is None:
                            questions = args[0]['questions']
                        check(args == [{'state': {'prompt': prompt}, 'questions': questions}], 'complete classification input')
                if decision is None:
                    result = dict(blocked=True, **metric)
                else:
                    target = all(decision[k] == baseline[k] for k in ('model', 'level'))
                    state_ok = all(decision[k] == baseline[k] for k in ('update', 'effective'))
                    result = dict(model=decision['model'], level=decision['level'], target=target, state=state_ok,
                                  args=prompt == base_prompt, **metric)
                check(result == row[router][arm], f'public score {i} {router} {arm}')
                writer.writerow([i, name, row['reason'], row['origin'], router, arm] + [result.get(k, '') for k in
                                 'model level target state args blocked opened text units history tool error classifier forbidden'.split()])
                counts = [result.get('target', False), all(result.get(k) for k in ('target', 'state', 'args')),
                          decision is None, metric['opened'], metric['text'], metric['units'], metric['classifier'], metric['forbidden']]
                totals[router, arm] = [a+b for a, b in zip(totals[router, arm], counts)]
    if folder:
        output = folder / 'audit.csv'
        if live:
            with output.open('xb') as f:
                f.write(ledger.getvalue().encode())
        else:
            check(output.read_bytes() == ledger.getvalue().encode(), 'ledger')
    return totals


def main():
    if sys.argv[1:] == ['--files']:
        verify(json.load(sys.stdin), Path.cwd() / 'checks', True)
        print('OK')
        return
    check(len(sys.argv) == 1 or (len(sys.argv) == 3 and sys.argv[1] == '--saved'), 'usage')
    public = (ROOT / 'experiments/data/v1.10/i11.json').read_bytes()
    packet = json.loads(public)
    for name, h in packet['hashes'].items():
        check(sha256((ROOT / name).read_bytes()).hexdigest() == h, name)
    folder = Path(sys.argv[2]) if len(sys.argv) == 3 else None
    if folder:
        expected = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(26)}
        for line in (folder / 'SHA256SUMS').read_text().splitlines():
            digest, name = line.split('  ')
            check(name in expected and not (folder / name).is_symlink(), 'manifest')
            expected.remove(name)
            check(sha256((folder / name).read_bytes()).hexdigest() == digest, 'private digest')
        check(not expected and (folder / 'result.json').read_bytes() == public, 'public result')
    for row in packet['rows']:
        for r in 'JT':
            row[r] = {a: packet['profiles'][i] for a, i in row[r].items()}
    print('router arm target full blocked headers text units calls unauthorized-text')
    for (r, a), counts in verify(packet['rows'], folder).items():
        print(r, a, *counts)
    print('26 histories; 416 projections;', 'private traces checked' if folder else 'public rows only')


if __name__ == '__main__':
    main()
