"""Check file truth before cleanup; also verify the published, ID-free projections."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]
MODES = ('off', 'refs', 'indexed')
NORMAL = ('linear', 'reopen', 'fork', 'steer', 'follow', 'tool', 'clone', 'change')
STOPS = ('before', 'user_end', 'gap', 'linked', 'stream', 'abort', 'complete')
PROMPTS = {'linear': 'ABA', 'reopen': 'ABA', 'fork': 'AA'}
WORDS = {'A': 'opalharbor', 'B': 'sageforest'}


def check(flag, msg):
    if not flag:
        raise ValueError(msg)


def digest(data):
    return sha256(data).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def query(path, sql, params=()):
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        return db.execute(sql, params).fetchall()
    finally:
        db.close()


def expected(script, retry):
    if script in NORMAL:
        return {'steer': 'AA', 'follow': 'AA', 'change': 'B'}.get(script, PROMPTS.get(script, 'A'))
    return ('' if script in STOPS[:2] else 'A') + ('BA' if retry else '')


def shape(script, retry):
    if script in NORMAL:
        return {'steer': 'UUR', 'follow': 'URUR', 'tool': 'URTR'}.get(script, 'UR' * len(PROMPTS.get(script, 'A')))
    return ('' if script in STOPS[:2] else 'U' if script in STOPS[2:5] else 'UR') + ('URUR' if retry else '')


def score(goal, observed):
    if goal is None:
        return 'held' if observed is None else 'wrong'
    if observed is None:
        return 'miss'
    return 'exact' if observed == goal else 'wrong'


def case(root, info, arm, retry, saved=None):
    mode, s = info['mode'], info['script']
    phase = 'normal' if s in NORMAL else 'stop'
    parts = [read(root / (phase + '.json'))]
    if retry:
        parts.append(read(root / 'retry.json'))
    check(all((p['mode'], p['arm'], p['script']) == (mode, arm, s) for p in parts), 'condition')
    frames = [frame for p in parts for frame in p['frames']]
    check(len(frames) == info['frames'], 'frames')
    loc = read(root / 'locator.json')
    file = Path(loc['file']).resolve()
    check(file.parent == (root / 'sessions').resolve() and file.suffix == '.jsonl', 'session location')
    raw = file.read_bytes()
    header, *entries = [json.loads(line) for line in raw.splitlines()]
    check(header['type'] == 'session' and header['id'] == loc['sessionId'], 'session header')
    ancestry = {}
    for e in entries:
        check(e['id'] not in ancestry and (e['parentId'] is None or e['parentId'] in ancestry), 'tree order')
        ancestry[e['id']] = e['parentId']
    labels = {'user': 'U', 'assistant': 'R', 'toolResult': 'T'}
    events = [e for e in entries if e['type'] == 'message' and e['message']['role'] in labels]
    roles = ''.join(labels[e['message']['role']] for e in events)
    check(roles == 'UR' + shape(s, retry), 'unexpected persisted message roles: ' + s)
    users = [e for e in events[2:] if e['message']['role'] == 'user']
    replies = [e for e in events[2:] if e['message']['role'] == 'assistant']
    check(len(users) == info['users'] and len(replies) == info['replies'] and roles.count('T') == info['tools'], 'roles')
    texts = [e['message']['content'][0]['text'] for e in users]
    check(texts == [WORDS[c] for c in expected(s, retry)], 'user bodies')
    reasons = [r['message']['stopReason'] for r in replies]
    want = ['stop'] * len(replies)
    if s in ('tool', 'abort'):
        want[0] = 'aborted' if s == 'abort' else 'toolUse'
    check(reasons == want, 'assistant outcome')
    if s == 'fork':
        for n, reply in enumerate(replies):
            cursor = reply['id']
            branch = set()
            while cursor is not None:
                branch.add(cursor)
                cursor = ancestry[cursor]
            check(users[n]['id'] in branch and users[1-n]['id'] not in branch, 'fork membership')
    db = root / 'project/.adaptive-pi/memory.sqlite'
    original = query(db, """SELECT * FROM journal_entries WHERE source_actor='user' AND content_hash=?""",
                     (digest(WORDS['A'].encode())[:32],))
    records = query(db, """SELECT content_hash,id,searchable_text FROM journal_entries
      WHERE source_actor='user' AND status='available' AND project_id=? AND session_id=? AND retention_until IS NULL""",
                    (loc['projectId'], loc['sessionId']))
    starts = PROMPTS.get(s, 'A') + ('BA' if retry else '')
    lookup = {h: (jid, text) for h, jid, text in records}
    check(len(records) == info['groups'] == (0 if mode == 'off' else len(set(starts))), 'group count')
    by_code = {}
    if mode != 'off':
        for code in set(starts):
            jid, body = lookup[digest(WORDS[code].encode())[:32]]
            check(body == (WORDS[code] if mode == 'indexed' else None), 'journal mode')
            by_code[code] = jid
    path = root / 'links.sqlite'
    links = query(path, 'SELECT journal,entry,origin FROM links') if path.is_file() else []
    attempts = [a for p in parts for a in p['attempts']]
    reference = set()
    enabled = arm == 'probe' and mode != 'off'
    check(len(attempts) == (len(starts) if enabled else 0), 'attempt count')
    for i, attempt in enumerate(attempts):
        code = starts[i]
        birth = code not in starts[:i]
        check(attempt['journal'] == by_code[code] and attempt['first'] == birth, 'creation versus hit')
        # In the queue fixtures the starting user is persisted BEFORE delivery
        # of the additional user. The latter does not create a new capture.
        early = s in STOPS[:2]
        goal = None if s == 'change' or (early and i == 0) else users[i - int(early)]['id']
        context = attempt.get('context', {})
        turn = attempt.get('turn', {})
        result = info['scores'][i]
        check(result['eligible'] == (goal is not None) and result['first'] == birth, 'eligibility')
        for arm_key, found in [('P', context.get('P')), ('T', turn.get('P')), ('L', context.get('L')), ('U', context.get('U'))]:
            check(score(goal, found) == result[arm_key], 'position score')
        if context.get('P'):
            check(context['P'] == goal, 'wrong relation')
            reference.add((by_code[code], goal, int(birth)))
    check(set(links) == reference and path.is_file() == bool(reference), 'persistent ledger')
    if arm == 'probe':
        check(len(links) == info['writes'] and sum(l[2] for l in links) == info['origins'], 'link counts')
        check(sum(len(json.dumps(l, separators=(',', ':')).encode()) for l in links) == info['payload'], 'logical payload')
    if phase == 'stop':
        before_len = saved['length'] if retry else len(raw)
        state = {'length': before_len, 'prefix': digest(raw[:before_len]), 'journal': digest(json.dumps(original).encode())}
        check(len(original) == 1 and (not retry or state == saved), 'original capture or session prefix changed')
        check(info['oldOrigin'] == any(j == by_code['A'] and flag for j, _, flag in links), 'first event')
        check(info['oldAppearances'] == sum(j == by_code['A'] for j, _, _ in links), 'all occurrences')
        return state
    return frames


def direct(data, prefixes):
    root = Path.cwd()
    retry = prefixes is not None
    if not retry:
        for i, info in enumerate(data['normal']):
            left, right = [case(root / f'case-{2*i+n}', info, arm, False) for n, arm in enumerate(('base', 'probe'))]
            for a, b in zip(left, right):
                check(a['input'] == b['input'] and a['tools'] == b['tools'], 'changed request')
            check(info['sameSystem'] == all(a['system'] == b['system'] for a, b in zip(left, right)), 'system comparison')
        for v in data['controls']['sizes']:
            file = root / f"size-{v['repeat']}-{v['policy']}.sqlite"
            check(file.stat().st_size == v['bytes'] == 4096 * query(file, 'PRAGMA page_count')[0][0], 'physical')
            check(query(file, 'SELECT count(*) FROM links')[0][0] == v['count'], 'rows')
            check(query(file, 'PRAGMA integrity_check') == [('ok',)], 'temporary ledger integrity')
    states = [case(root / f'case-{48+i}', info, 'probe', retry, prefixes[i] if retry else None)
              for i, info in enumerate(data['stops'])]
    return True if retry else states


def verify():
    report = read(ROOT / 'experiments/data/v1.10/i6.json')
    for path, sha in report['hashes'].items():
        check(digest((ROOT / path).read_bytes()) == sha, path)
    check(report['verified_raw_files'] and report['matching_pairs'] == 24, 'files')
    for group in ('normal', 'stops', 'retry'):
        rows = report[group]
        design = product(MODES, NORMAL) if group == 'normal' else product(MODES[1:], STOPS)
        check([(r['mode'], r['script']) for r in rows] == list(design), 'design')
        retry = group == 'retry'
        for row in rows:
            s = row['script']
            seq = shape(s, retry)
            check((row['users'], row['replies'], row['tools']) == tuple(seq.count(c) for c in 'URT'), 'shape')
            starts = (PROMPTS.get(s, 'A') + ('BA' if retry else '')) if row['mode'] != 'off' else ''
            check(row['groups'] == len(set(starts)) and len(row['scores']) == len(starts), 'groups')
            writes = origins = 0
            for i, v in enumerate(row['scores']):
                fresh = starts[i] not in starts[:i]
                absent = i == 0 and s in ('before', 'user_end', 'change')
                p = 'held' if absent else 'miss' if not i and s == 'gap' else 'exact'
                late = 'miss' if not i and s in ('linked', 'stream') else p
                check(v['eligible'] != absent and v['first'] == fresh, 'eligibility')
                check(v['P'] == p and v['T'] == late and v['E'] in (False, None), 'capture time')
                check(v['L'] == ('wrong' if s == 'steer' else p) and v['U'] == ('miss' if s == 'steer' else p), 'same text')
                if p == 'exact':
                    writes += 1
                    origins += int(fresh)
            check((row['writes'], row['origins'], row['payload']) == (writes, origins, 53*writes), 'cost')
            if group != 'normal':
                check(row['firstUser'] == (s not in STOPS[:2]), 'saved user')
                check(row['oldOrigin'] == (s in STOPS[3:]) and row['oldAppearances'] == int(s in STOPS[3:])+int(retry), 'retry')
        totals = Counter(v['P'] for row in rows for v in row['scores'])
        print(group, len(rows), dict(totals))
    for entry in report['controls']['sizes']:
        count = 0 if not entry['repeat'] else 4096 if entry['policy'] == 'all' else 4096 // entry['repeat']
        check(entry['logical'] == count * 53 and entry['count'] == count and entry['bytes'] == 4096 * entry['pages'], 'size')
    print('File and SQLite comparisons run inside audit_i6.mjs, before and after the 14 restarts.')


if __name__ == '__main__':
    if sys.argv[1:] == ['--files']:
        print(json.dumps(direct(**json.load(sys.stdin))))
    else:
        verify()
