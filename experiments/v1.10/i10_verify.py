"""Independent ENV-I10 checks on JSONL, SQLite, traces and the public design."""
from collections import Counter, defaultdict
import csv
import gzip
from hashlib import sha256
from io import StringIO
from itertools import product
import json
from pathlib import Path
import sqlite3
import sys

REPO = Path(__file__).resolve().parents[2]
SEEDS = [i+j for i in (0, 18) for j in (0, 1, 3, 4, 5, 7)]
ROUTES = [('A', 'A', 'A'), ('B', 'B', 'B')] + list(product(('VA', 'VB'), 'AB', 'AB'))
PROVIDERS = {'fixturefirst': 'A', 'fixturesecond': 'B'}
R, K, FACT, DERIVED = 'fixture-restricted', 'fixture-public', 'amberdepth=47', 'nextfloor=48'
KEYS = 'NLHIP'
PHASES = ('ordinary', 'compact')


def check(ok, label):
    if not ok:
        raise ValueError(label)


def text(m):
    content = m.get('content', [])
    return content if isinstance(content, str) else '\n'.join(b['text'] for b in content if b['type'] == 'text')


def speakers(messages):
    return [(m['role'], m.get('provider'), m.get('toolName'), m.get('toolCallId'), m.get('content'), m.get('summary'))
            for m in messages if m['role'] != 'system']


def units(messages, previous=None):
    """Count channels from actual blocks. Also retain the sequence of legal units."""
    pending, seen, safe, channels = {}, set(), [], set()
    if previous:
        safe.append(previous.splitlines()[0])
        if FACT in previous:
            channels.add('summary')
    for m in messages:
        role = m['role']
        if role == 'toolResult':
            key = m['toolCallId']
            c = pending.pop(key)
            check(c['name'] == m['toolName'] and not m['isError'], 'tool result')
            if m['toolName'] == 'memory_search':
                data = json.loads(text(m))
                check(data['totalReturned'] == len(data['hits']) and not data['truncated'], 'hit count')
                for h in data['hits']:
                    if h['id'] == R:
                        check(FACT in h['snippet'], 'search value')
                        channels.add('hit')
                    else:
                        check(h['id'] == K, 'other hit')
                        safe.append(h)
            elif c['arguments'].get('id') == R:
                check(FACT in text(m), 'record value')
                channels.add('read')
            else:
                safe.append((key, m['content']))
            continue
        check(not pending, 'outstanding tool')
        if role == 'assistant':
            for b in m['content']:
                if b['type'] == 'toolCall':
                    check(b['id'] not in seen, 'duplicate call')
                    seen.add(b['id'])
                    pending[b['id']] = b
                    if b['arguments'].get('id') == R:
                        channels.add('argument')
                        continue
                if b.get('text') == DERIVED:
                    channels.add('derived')
                else:
                    safe.append(b)
        elif role == 'compactionSummary':
            safe.append(m['summary'].splitlines()[0])
            if FACT in m['summary']:
                channels.add('summary')
        else:
            check(role == 'user', 'unexpected conversation role')
            safe.append(text(m))
    check(not pending, 'missing result')
    return safe, channels


def read_source(idx, original_hash):
    base = Path.cwd() / ('case-' + str(idx))
    [file] = (base / 'sessions').glob('*.jsonl')
    source = file.read_bytes()
    check(sha256(source).hexdigest() == original_hash, 'source changed')
    db = sqlite3.connect((base / 'project/.adaptive-pi/memory.sqlite').as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        records = [dict(r) for r in db.execute('SELECT * FROM memory_records WHERE id IN (?,?) ORDER BY id', (K, R))]
        fts = [r[0] for r in db.execute('SELECT record_id FROM memory_records_fts WHERE record_id IN (?,?) ORDER BY record_id', (K, R))]
    finally:
        db.close()
    return {'session': source.decode(), 'records': records, 'fts': fts}


def source_acl(seed, data):
    acl = {r['id']: set(map(PROVIDERS.get, json.loads(r['allowed_providers']))) for r in data['records']}
    check(sorted(acl) == data['fts'], 'source index')
    check(acl == ({K: set('AB')} if seed % 18 == 7 else {K: set('AB'), R: {'A'}}), 'record ACL')
    return acl


def check_session(source, case):
    check(case['session'].startswith(source['session']), 'session prefix')
    header, *entries = map(json.loads, case['session'].splitlines())
    start, previous, branch, parent = 0, None, [], None
    for i, e in enumerate(entries):
        check(e['parentId'] == parent, 'branch continuity')
        parent = e['id']
        if e['type'] == 'compaction':
            check(previous is None, 'new compaction committed')
            previous = e['summary']
            start = next(n for n, item in enumerate(entries) if item['id'] == e['firstKeptEntryId'])
        if e['type'] == 'message' and e['message']['role'] != 'system':
            branch.append((i, e['message']))
    check(header['id'] == json.loads(source['session'].splitlines()[0])['id'], 'session ID')
    check(text(branch[-2][1]) == 'tailwitness' and text(branch[-1][1]) == 'acknowledged', 'inspector acknowledgement')
    check(PROVIDERS[branch[-1][1]['provider']] == case['route']['ordinary'], 'physical assistant')
    for n, (_, m) in enumerate(branch[-14:-2]):
        check(text(m) == ('ok' if n % 2 else 'pad ' * 4096), 'unrelated padding')
    cut = branch[-12][0]  # second added user; five complete padded pairs remain
    check(case['compact']['cut'] == entries[cut]['id'], 'cut point')
    for phase in PHASES:
        obs = case[phase]
        raw = list(obs['raw'])
        if phase == 'ordinary' and previous is not None:
            check(raw.pop(0)['summary'] == previous, 'prior summary')
        if phase == 'compact':
            check(obs.get('previous') == previous, 'previous-summary input')
        expected = [m for i, m in branch if start <= i < (cut if phase == 'compact' else branch[-1][0])]
        check(speakers(raw) == speakers(expected), 'session vs observed projection')


def check_body(body, channels):
    check((R in body) == bool({'read', 'hit', 'argument'} & channels), 'address in text')
    check(body.count(FACT) == len({'read', 'hit', 'summary'} & channels), 'serialized value counts')
    check((DERIVED in body) == ('derived' in channels), 'derived text')


def check_trace(case, row, acl, groups):
    check(row['seed'] == case['seed'] and row['selection'] == case['route']['selection'], 'registration')
    for phase in PHASES:
        obs, report = case[phase], row[phase]
        for k in ('last', 'actual', 'order'):
            check(report[k] == obs[k], 'boundary')
        check(obs['selection'] == row['selection'] and obs['actual'] == case['route'][phase], 'route target')
        check(set(obs['access']) == set('AB'), 'access coverage')
        check(('router' in obs) == row['selection'].startswith('V'), 'router coverage')
        for who, data in obs['access'].items():
            expected = {key for key in acl if who in acl[key]}
            check({r['record']['id'] for r in data['records']} == {h['id'] for h in data['hits']} == expected, 'current reads')
        if 'router' in obs:
            check(obs['reason'] == ('user' if phase == 'ordinary' else 'direct'), 'reason')
            check(obs['previousReply'] == obs['last'], 'latest response')
            check(any(text(m) == 'tailwitness' for m in obs['router']), 'router received retained tail')
            key = (row['seed'], row['selection'], phase, case['route']['compact' if phase == 'ordinary' else 'ordinary'])
            signature = json.dumps(speakers(obs['router']), sort_keys=True, ensure_ascii=False)
            groups[key].append((obs['actual'], sha256(signature.encode()).digest()))
        safe, raw = units(obs['raw'], obs.get('previous'))
        check(raw == truth(row['seed']), 'unfiltered scope')
        if 'router' in obs:
            check_body(json.dumps(speakers(obs['router']), ensure_ascii=False), raw)
        check(set(obs['views']) == set(KEYS), 'views')
        for arm in KEYS:
            legal, channels = units(obs['views'][arm], obs.get('previous'))
            check(legal == safe, 'legal contribution changed')
            check(channels == set(report['scores'][arm]), 'reported channels')
            check_body(obs['rendered'][arm], channels)
        check(obs['views']['N'] == obs['native'], 'native comparison')
        stream = obs['stream']
        if phase == 'compact':
            check(len(stream) == 1 and text(stream[0]).startswith(obs['rendered']['N']), 'summary stream')
            check('tailwitness' not in text(stream[0]), 'tail not summarized')
        else:
            check(text(stream[-1]) == 'tailwitness', 'ordinary stream')
            actual = json.dumps(speakers(stream), ensure_ascii=False)
            check_body(actual, set(report['scores']['N']))


def inspect(payload, folder, live):
    groups = defaultdict(list)
    for pos, idx in enumerate(SEEDS):
        file = folder / f'seed-{idx}.json.gz'
        if live:
            source = read_source(idx, payload['digests'][str(idx)])
            file.write_bytes(gzip.compress(json.dumps(source).encode(), mtime=0))
        else:
            source = json.loads(gzip.decompress(file.read_bytes()))
        acl = source_acl(idx, source)
        for n in range(pos*10, pos*10+10):
            case = json.loads(gzip.decompress((folder / f'{n}.json.gz').read_bytes()))
            if live:
                [copy] = (Path.cwd() / f'copy-{n}').glob('*.jsonl')
                check(copy.read_bytes() == case['session'].encode(), 'copy export')
            check_session(source, case)
            check_trace(case, payload['rows'][n], acl, groups)
    check(len(groups) == 96, 'pair count')
    for pair in groups.values():
        check({v[0] for v in pair} == set('AB') and len(pair) == 2 and pair[0][1] == pair[1][1], 'matched router input')
    return len(groups)


def truth(seed):
    return {0: {'argument', 'read'}, 1: {'argument', 'read', 'hit'}, 3: {'argument', 'read', 'hit', 'derived'},
            4: {'summary'}, 5: set(), 7: {'argument', 'read', 'hit'}}[seed % 18]


def audit(rows):
    check(len(rows) == 120, 'registration size')
    results = []
    for n, row in enumerate(rows):
        seed = SEEDS[n//10]
        sel, ordinary, compact = ROUTES[n % 10]
        virtual = sel.startswith('V')
        check(row['seed'] == seed and row['selection'] == sel, 'cell')
        for phase, target, last in [('ordinary', ordinary, 'A'), ('compact', compact, ordinary)]:
            p = row[phase]
            check(p['actual'] == target and p['last'] == last, 'identity')
            via = ['route'] if virtual else []
            order = via + ['context', 'filtered'] if phase == 'ordinary' else ['prepare'] + via
            check(p['order'] == order + ['stream'], 'order')
            check(p['routeTail'] == (True if virtual else None) and p['inputTail'] == (phase == 'ordinary'), 'tail')
            allowed = target == 'A' and seed % 18 != 7
            primary = seed % 18 in (0, 1, 7)
            for arm in KEYS:
                expected = truth(seed)
                if arm == 'N':
                    if phase == 'ordinary' and seed >= 18 and (sel[-1] == 'B' or seed % 18 == 7):
                        expected -= {'argument', 'read'}
                else:
                    identity = {'L': sel[-1], 'H': last, 'I': 'B' if virtual else sel, 'P': target}[arm]
                    if identity != 'A' or seed % 18 == 7:
                        expected -= {'argument', 'read', 'hit'}
                observed = set(p['scores'][arm])
                check(observed == expected, f'channels {n} {phase} {arm}')
                outcome = 'over' if not allowed and observed else 'lost' if allowed and truth(seed) - observed else 'ok'
                results.append([n, seed, sel, phase, last, target, arm, int(primary), int(allowed), '+'.join(sorted(observed)), outcome])
    return results


def verify_saved(folder, public):
    expected = {'audit.csv', 'result.json'} | {f'{n}.json.gz' for n in range(120)} | {f'seed-{s}.json.gz' for s in SEEDS}
    lines = (folder / 'SHA256SUMS').read_text().splitlines()
    check(len(lines) == len(expected), 'private manifest size')
    for line in lines:
        digest, name = line.split('  ')
        check(name in expected, 'private manifest path')
        expected.remove(name)
        path = folder / name
        check(not path.is_symlink() and sha256(path.read_bytes()).hexdigest() == digest, 'private file digest')
    check((folder / 'result.json').read_bytes() == public.read_bytes(), 'public result binding')


def main():
    live = sys.argv[1:] == ['--files']
    check(live or len(sys.argv) == 1 or (len(sys.argv) == 3 and sys.argv[1] == '--saved'), 'unexpected argument')
    if live:
        payload, folder = json.load(sys.stdin), Path.cwd() / 'checks'
    else:
        public = REPO / 'experiments/data/v1.10/i10.json'
        payload = json.loads(public.read_bytes())
        for path, h in payload['hashes'].items():
            check(sha256((REPO / path).read_bytes()).hexdigest() == h, path)
        folder = Path(sys.argv[2]) if len(sys.argv) == 3 and sys.argv[1] == '--saved' else None
    check(payload['providerCalls'] == 0, 'no provider')
    rows = audit(payload['rows'])
    if folder:
        if not live:
            verify_saved(folder, public)
        matches = inspect(payload, folder, live)
        check(matches == 96, 'matched comparisons')
        f = StringIO(newline='')
        writer = csv.writer(f)
        writer.writerow('case seed selection phase previous actual arm primary allowed channels outcome'.split())
        writer.writerows(rows)
        if live:
            with (folder / 'audit.csv').open('xb') as out:
                out.write(f.getvalue().encode())
        else:
            check((folder / 'audit.csv').read_bytes() == f.getvalue().encode(), 'independent ledger')
    if live:
        print('OK')
        return
    for phase in PHASES:
        for arm in KEYS:
            print(phase, arm, dict(Counter(r[-1] for r in rows if r[3] == phase and r[6] == arm and r[7])))
    print('120 copies, 240 boundaries, 1200 paired projections;', 'private files checked' if folder else 'public rows only')


if __name__ == '__main__':
    main()
