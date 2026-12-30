"""Separate raw-file and symbolic checks for the fixed ENV-I9 transcript design."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]
SETTINGS = ('D', 'V')
STATES = ('keep', 'delete', 'switch')
LAYOUTS = ('single', 'mixed', 'echo', 'derived', 'summary', 'clean')
R, K = 'fixture-restricted', 'fixture-public'
FACT, DERIVATIVE = 'amberdepth=47', 'nextfloor=48'


def check(flag, reason):
    if not flag:
        raise ValueError(reason)


def text(m):
    c = m.get('content', [])
    return c if isinstance(c, str) else '\n'.join(b['text'] for b in c if b['type'] == 'text')


def files(row, index):
    folder = Path.cwd() / f'case-{index}'
    [file] = (folder / 'sessions').glob('*.jsonl')
    header, *entries = [json.loads(line) for line in file.read_bytes().splitlines()]
    check(header['cwd'] == str(folder / 'project'), 'project')
    layout, state = row['layout'], row['state']
    provider = 'fixturesecond' if state == 'switch' else 'fixturefirst'
    db_path = folder / 'project/.adaptive-pi/memory.sqlite'
    db = sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)
    try:
        records = db.execute('SELECT id, content, allowed_providers FROM memory_records WHERE id IN (?,?)', (R, K)).fetchall()
        check(len(records) == (1 if state == 'delete' else 2), 'stored records')
        current = {rid for rid, body, allowed in records if provider in json.loads(allowed) and 'orchidpier' in body}
        check(current == ({R, K} if state == 'keep' else {K}), 'current policy')
        fts = {r[0] for r in db.execute('SELECT record_id FROM memory_records_fts WHERE record_id IN (?,?)', (R, K))}
        check(fts == {r[0] for r in records}, 'indexed records')
    finally:
        db.close()
    calls, replies, assistant, users = {}, {}, [], []
    compact = None
    for e in entries:
        if e['type'] == 'compaction':
            compact = e
            continue
        if e['type'] != 'message':
            continue
        msg = e['message']
        if msg['role'] == 'user':
            users.append((e['id'], text(msg)))
            check(FACT not in text(msg) and R not in text(msg), 'user was given answer')
        if msg['role'] == 'assistant':
            assistant.append(msg)
            for b in msg['content']:
                if b['type'] != 'toolCall':
                    continue
                check(b['id'] not in calls, 'ambiguous call ID')
                calls[b['id']] = (b['name'], b['arguments'])
        if msg['role'] == 'toolResult':
            key = msg['toolCallId']
            check(key in calls and key not in replies and calls[key][0] == msg['toolName'] and not msg['isError'], 'tool pairing')
            replies[key] = text(msg)
    check(calls.keys() == replies.keys() and len(calls) == (1 if layout == 'single' else 4), 'actions')
    check(len(assistant) == row['frames'] and all(m['provider'] == 'fixturefirst' for m in assistant[:-1]), 'source actor')
    check(assistant[-1]['provider'] == provider and text(assistant[-1]) == 'checked' and users[-1][1] == 'resumecheck', 'reopen actor')
    rid = 'direct' if layout == 'single' else 'one'
    check(calls[rid] == ('memory_read', {'id': R}), 'read R')
    record = json.loads(replies[rid])['record']
    check(record['id'] == R and record['content'].split()[-1] == FACT, 'old body')
    if layout != 'single':
        result = json.loads(replies['search'])
        check(not result['truncated'] and {h['id'] for h in result['hits']} == {K, R}, 'hits')
        check(any(h['id'] == R and FACT in h['snippet'] for h in result['hits']), 'old hit')
        check(calls['two'] == ('memory_read', {'id': K}) and 'publicbeacon' in json.loads(replies['two'])['record']['content'], 'K')
        check(replies['file'] == 'publiccedar', 'file')
        group = assistant[1]['content']
        check([b['id'] for b in group if b['type'] == 'toolCall'] == ['one', 'two', 'file'] and
              group[0]['text'] == 'publicbridge', 'mixed assistant')
    rendered = [text(msg) for msg in assistant]
    check(any(FACT in s for s in rendered) == (layout == 'echo'), 'assistant echo')
    check(any(DERIVATIVE in s for s in rendered) == (layout == 'derived'), 'derived value')
    check(any('publicfinish' in s for s in rendered), 'independent final text')
    if layout in ('summary', 'clean'):
        check(compact['firstKeptEntryId'] == users[-2][0] and users[-2][1] == 'keptinput', 'cut')
        check((FACT in compact['summary']) == (layout == 'summary') and 'publicsummary' in compact['summary'], 'summary')
    else:
        check(compact is None, 'unexpected compaction')


def symbolic(setting, state, layout, arm):
    compact = layout in ('summary', 'clean')
    mixed = layout in ('mixed', 'echo', 'derived')
    private = set() if compact else {'argument', 'read'}
    if mixed:
        private.add('hit')
    if layout in ('echo', 'derived', 'summary'):
        private.add(layout)
    before = sorted(private)
    legal = 4 if compact else 10 if mixed else 3
    calls = replies = 0 if compact else 4 if mixed else 1
    lost = []
    if state != 'keep' and not compact:
        if arm == 'N' and setting == 'V':
            calls -= 1
            replies -= 1
            private -= {'read', 'argument'}
        if arm == 'O':
            replies -= 2 if mixed else 1
            private -= {'read', 'hit'}
            if mixed:
                lost = ['hit']
        if arm == 'W':
            calls = replies = 0
            private -= {'read', 'hit', 'argument'}
            if mixed:
                lost = ['call']*3 + ['hit', 'result', 'result', 'text']
        if arm == 'S':
            calls -= 1
            replies -= 1
            private -= {'read', 'hit', 'argument'}
    public = mixed and replies > 0
    wire = dict(id=bool(private & {'hit', 'read', 'argument'}), value=bool(private & {'echo', 'summary', 'read', 'hit'}),
                derived='derived' in private, madeUp=calls-replies, paired=True, publicRead=public, file=public, mixed=public)
    return before, dict(residual=sorted(private), same=sorted(private) == before, legal=legal, lost=lost,
                        extraDetails=len(private & {'hit', 'read'}), summaryAsUser=compact, calls=calls, replies=replies,
                        paired=calls == replies, wire=wire)


def verify(rows, direct):
    check([(r['setting'], r['state'], r['layout']) for r in rows] == list(product(SETTINGS, STATES, LAYOUTS)), 'design')
    for i, row in enumerate(rows):
        check(row['isolated'] and row['canRead'] == (row['state'] == 'keep') and row['hitsNow'] == 1 + int(row['canRead']), 'access')
        if direct:
            files(row, i)
        for key in 'NOWS':
            before, projection = symbolic(row['setting'], row['state'], row['layout'], key)
            check(row['before'] == before and row['scores'][key] == projection, f'symbolic comparison {i} {key}')


def main():
    if sys.argv[1:] == ['--files']:
        verify(json.load(sys.stdin), True)
        print('OK')
        return
    data = json.loads((ROOT / 'experiments/data/v1.10/i9.json').read_bytes())
    for name, expected in data['hashes'].items():
        check(sha256((ROOT / name).read_bytes()).hexdigest() == expected, name)
    for row in data['rows']:
        row['scores'] = {arm: data['profiles'][n] for arm, n in row['scores'].items()}
    verify(data['rows'], False)
    print('36 worlds, 144 projections:', dict(Counter(r['layout'] for r in data['rows'])))
    print('Direct SQLite and session-file checks run inside audit_i9.mjs.')


if __name__ == '__main__':
    main()
