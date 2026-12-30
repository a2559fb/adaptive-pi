"""Reconstruct the registered cut and text contributions without invoking Pi."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]
FACT, R = 'amberdepth=47', 'fixture-restricted'


def check(ok, label):
    if not ok:
        raise ValueError(label)


def text(message):
    content = message['content']
    return content if isinstance(content, str) else ''.join(b['text'] for b in content if b['type'] == 'text')


def history(messages):
    sources, public, ordinary = set(), False, False
    for m in messages:
        if m['role'] == 'toolResult':
            t = text(m)[:2000]  # these short tool results are ASCII
            if FACT in t:
                sources.add({'memory_search': 'hit', 'memory_read': 'read'}[m['toolName']])
            public |= 'publicbeacon' in t
            ordinary |= 'publiccedar' in t
        if m['role'] == 'assistant':
            for b in m['content']:
                if b['type'] == 'toolCall' and b['arguments'].get('id') == R:
                    sources.add('argument')
            if FACT in text(m):
                sources.add('echo')
            if 'nextfloor=48' in text(m):
                sources.add('derived')
    return dict(count=len(messages), sources=sorted(sources), public=public, file=ordinary)


def files(row, index, digest):
    folder = Path.cwd() / f'case-{index}'
    [file] = (folder / 'sessions').glob('*.jsonl')
    raw = file.read_bytes().splitlines(keepends=True)
    check(sha256(b''.join(raw[:-12])).hexdigest() == digest, 'original session prefix')
    header, *entries = [json.loads(line) for line in raw]
    check(header['cwd'] == str(folder / 'project'), 'scope')
    parent = None
    for entry in entries:
        check(entry['parentId'] == parent, 'unexpected branch')
        parent = entry['id']
    provider = 'fixturesecond' if row['state'] == 'switch' else 'fixturefirst'
    db = sqlite3.connect((folder / 'project/.adaptive-pi/memory.sqlite').as_uri() + '?mode=ro', uri=True)
    try:
        result = db.execute('SELECT allowed_providers FROM memory_records WHERE id=?', (R,)).fetchone()
        check((result is None) == (row['state'] == 'delete'), 'deletion')
        if result:
            check((provider in json.loads(result[0])) == (row['state'] == 'keep'), 'provider policy')
    finally:
        db.close()
    for i, entry in enumerate(entries[-12:]):
        m = entry['message']
        if i % 2:
            check(m['role'] == 'assistant' and m['provider'] == provider and text(m) == 'ok', 'assistant padding')
        else:
            check(m['role'] == 'user' and text(m) == 'pad ' * 4096, 'user padding')
    # Five complete added pairs reach 20,000 estimated tokens, four do not.
    # The cut is the second padded user, independent of the original prefix.
    cut = len(entries) - 10
    check(row['padded']['cut'] == cut and entries[cut]['message']['role'] == 'user', 'retained tail')
    check(4 * (4096 + 1) < 20000 <= 5 * 4096, 'budget')
    start, previous = 0, 'absent'
    for entry in entries[:cut]:
        if entry['type'] == 'compaction':
            start = next(i for i, e in enumerate(entries) if e['id'] == entry['firstKeptEntryId'])
            previous = 'restricted' if FACT in entry['summary'] else 'public'
    messages = [e['message'] for e in entries[start:cut] if e['type'] == 'message' and e['message']['role'] != 'system']
    check(row['padded']['history'] == history(messages), 'serialized channels')
    check(row['padded']['previous'] == previous, 'previous-summary channel')


def verify(rows, main):
    check(len(rows) == len(main['rows']) == 36, 'size')
    comparisons = Counter()
    for row, prior in zip(rows, main['rows']):
        check(all(row[k] == prior[k] for k in ('layout', 'state', 'setting')), 'same worlds')
        check(row['short'] == dict(events=0, contexts=0), 'short')
        p = row['padded']
        check(p['events'] == 1 and p['contexts'] == 0 and not p['split'] and p['prefix'] == history([]), 'manual cancellation')
        compact, single = row['layout'] in ('summary', 'clean'), row['layout'] == 'single'
        check(p['cut'] == (18 if compact else 11 if single else 15) + int(row['state'] == 'switch'), 'cut point')
        check(p['previous'] == {'summary': 'restricted', 'clean': 'public'}.get(row['layout'], 'absent'), 'previous')
        h = p['history']
        check(h['count'] == (6 if compact else 8 if single else 12), 'conversation size')
        check(h['public'] == h['file'] == (not compact and not single), 'ordinary channels')
        prepared = h['sources'] + (['summary'] if p['previous'] == 'restricted' else [])
        check(prepared == prior['before'], 'pre-context vs compaction')
        if prior['state'] != 'keep' and prior['setting'] == 'V':
            ordinary = main['profiles'][prior['scores']['N']]['residual']
            comparisons.update(set(prepared) - set(ordinary))
    check(comparisons == {'read': 8, 'argument': 8}, 'additional channels')


def main():
    original = json.loads((ROOT / 'experiments/data/v1.10/i9.json').read_bytes())
    if sys.argv[1:] == ['--files']:
        payload = json.load(sys.stdin)
        check(payload['streams'] == 0 and len(payload['digests']) == 36, 'no stream')
        for i, row in enumerate(payload['rows']):
            files(row, i, payload['digests'][i])
        verify(payload['rows'], original)
        print('OK')
        return
    data = json.loads((ROOT / 'experiments/data/v1.10/i9-controls.json').read_bytes())
    for name, expected in data['hashes'].items():
        check(sha256((ROOT / name).read_bytes()).hexdigest() == expected, name)
    check(data['streams'] == data['model_requests'] == 0, 'stopped before generation')
    for row in data['rows']:
        row['padded'] = data['profiles'][row['padded']]
    verify(data['rows'], original)
    print('36 matched histories; 36 too short, 36 cancelled; file checks run inside audit_i9_controls.mjs.')


if __name__ == '__main__':
    main()
