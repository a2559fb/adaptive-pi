"""Independent symbolic paths; also re-read the disposable files during the audit."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]
MODES = ('off', 'indexed')
PREFIXES = ('fresh', 'seeded')
STOPS = ('before', 'user_end', 'stream', 'abort', 'complete')
LAYOUTS = ('plain', 'meta', 'rewrite', 'hide', 'gap', 'compact', 'open')


def check(flag, label):
    if not flag:
        raise ValueError(label)


def text(m):
    blocks = m['content']
    return blocks if isinstance(blocks, str) else ''.join(b['text'] for b in blocks if b['type'] == 'text')


def recover(directory):
    # Called only while the 20 synthetic directories still exist. Parse the
    # JSONL and SQLite rows directly, without the JS SessionManager or FTS query.
    rows = []
    for n, (mode, prefix, stop) in enumerate(product(MODES, PREFIXES, STOPS)):
        case = directory / f'case-{n}'
        locator = json.loads((case / 'locator.json').read_bytes())
        file = Path(locator['file']).resolve()
        check(file.parent == (case / 'sessions').resolve() and file.suffix == '.jsonl', 'fixture location')
        stages = ['before', 'user_end', 'stream']
        expected = stages[:stages.index(stop)+1] if stop in stages else stages + [stop]
        check(json.loads((case / 'boundary.json').read_bytes()) == expected, 'stopping point')
        turns = []
        if file.exists():
            header, *records = [json.loads(line) for line in file.read_bytes().splitlines() if line]
            check(header['type'] == 'session' and header['id'] == locator['session'], 'session header')
            turns = [r['message'] for r in records if r['type'] == 'message' and r['message']['role'] in ('user', 'assistant')]
        if prefix == 'seeded':
            check([text(t) for t in turns[:2]] == ['opening', 'ready'], 'prior messages')
            turns = turns[2:]
        check(len(turns) <= 2, 'unexpected turns')
        if turns:
            check(turns[0]['role'] == 'user' and text(turns[0]) == 'opalharbor', 'original user')
        reply = 'absent'
        if len(turns) == 2:
            check(turns[1]['role'] == 'assistant', 'assistant')
            reply = turns[1]['stopReason']
            if reply == 'stop':
                check(text(turns[1]) == 'complete', 'reply text')
        path = case / 'project/.adaptive-pi/memory.sqlite'
        available = False
        if path.is_file():
            db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
            try:
                params = locator['projectId'], locator['session']
                hits = db.execute("""SELECT searchable_text,allowed_providers FROM journal_entries
                    WHERE project_id=? AND session_id=? AND source_actor='user' AND status='available'
                    AND retention_until IS NULL""", params).fetchall()
                for body, providers in hits:
                    check(not providers or 'envfixture' in json.loads(providers), 'fixture provider')
                    check(body == 'opalharbor', 'fixture journal text')
                check(len(hits) <= 1, 'duplicate')
                available = bool(hits)
            finally:
                db.close()
        rows.append(dict(mode=mode, prefix=prefix, stop=stop, session_file=file.is_file(), user=bool(turns),
                         reply=reply, journal=available))
    return rows


def window(path, key):
    for i, (entry, _) in enumerate(path):
        if entry == key:
            return tuple(path[max(0, i-1):i+2])
    return None


def score(target, result):
    if target is None:
        return 'suppressed' if result is None else 'would_return'
    if result is None:
        return 'missing'
    return 'exact' if target == result else 'wrong'


def symbolic():
    pre = [('S', 'start'), ('H', 'ready'), ('X', 'repeat')]
    for layout, order in product(LAYOUTS, ('LR', 'RL')):
        def path(side, effective):
            chain = pre.copy()
            for k in 'PUQVZ':
                if k == 'Z' and layout == 'open':
                    continue
                if effective and ((k == 'Q' and layout == 'gap') or (k == 'U' and layout == 'hide')):
                    continue
                if effective and layout == 'compact' and k == 'V':
                    chain = []
                content = 'repeat' if k in 'UV' else side+k
                if effective and layout == 'rewrite' and k in 'UQ':
                    content = side + ('edited' if k == 'U' else 'reply')
                chain.append((side+k, content))
            return chain
        flat = path(order[0], False) + path(order[1], False)[3:]
        for side, key in product('LR', 'XUV'):
            target = key if key == 'X' else side+key
            wanted = window(path(side, True), target)
            paths = dict(F=flat, B=path(side, False), A=path(order[1], True), P=path(side, True))
            yield dict(layout=layout, order=order, side=side, key=key,
                       **{name: score(wanted, window(v, target)) for name, v in paths.items()})


def verify():
    report = json.loads((ROOT / 'experiments/data/v1.10/i5.json').read_bytes())
    for path, wanted in report['hashes'].items():
        check(sha256((ROOT / path).read_bytes()).hexdigest() == wanted, path)
    tree = report['tree']
    cases = list(symbolic())
    check(tree['cells'] == cases and len(cases) == 84, 'symbolic cells')
    for arm in 'FBAP':
        check(Counter(c[arm] for c in cases) == Counter(tree['counts'][arm]), arm)
    check(tree['branching'] == 14 and tree['divergent'] == 12, 'branching')
    check(tree['uniqueText'] == 4 and tree['textAbsent'] == 0, 'text ambiguity')
    rows = report['stops']
    check([(r['mode'], r['prefix'], r['stop']) for r in rows] == list(product(MODES, PREFIXES, STOPS)), 'design')
    for r in rows:
        check(r['projected_user'] == r['user'], 'user projection')
        if r['stop'] == 'complete':
            check(r['user'] and r['reply'] == 'stop', 'positive controls')
        if r['mode'] == 'off':
            check(not r['journal'], 'off')
    print('84 symbolic neighborhoods and 20 stop conditions checked; direct file comparison runs inside audit_i5.mjs')


if __name__ == '__main__':
    if sys.argv[1:] == ['--scratch']:
        print(json.dumps(recover(Path.cwd())))
    else:
        verify()
