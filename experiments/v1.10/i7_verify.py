"""Independent parser for the registered, synthetic v3 files only."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
WORDS = dict(A='opalharbor', B='sageforest', C='basaltmark', D='radio\nsignal', none='tulipcoast')
CASES = 'single repeat fork cut hide remove insert compact assistant escaped unicode open blocks'.split()
ARMS = 'PNREG'


def check(flag, what):
    if not flag:
        raise ValueError(what)


def blocks(msg):
    c = msg['content']
    return [c] if isinstance(c, str) else [b['text'] for b in c if b['type'] == 'text']


def project(items, end):
    by_id = {e['id']: e for e in items}
    path = []
    while end:
        e = by_id[end]
        path.insert(0, e)
        end = e['parentId']
    check(len(path) <= len(items), 'chain')
    for c in path:
        if c['type'] == 'compaction':
            path = path[[e['id'] for e in path].index(c['firstKeptEntryId']):]
            break
    edits = {e['targetId']: e['replacement'] for e in path if e['type'] == 'context_edit'}
    out = []
    for e in path:
        if e['type'] != 'message':
            continue
        current = edits.get(e['id'], e['message'])
        if current is not None:
            out.append(dict(id=e['id'], role=e['message']['role'], blocks=blocks(current)))
    return out


def files(padding):
    folder = Path.cwd() / ('size-' + str(padding))
    check(sorted(f.name for f in folder.iterdir()) == sorted(name + '.jsonl' for name in CASES), 'inventory')
    sources = {}
    for name in CASES:
        raw = (folder / (name + '.jsonl')).read_bytes()
        header, *rows = [json.loads(line) for line in raw.splitlines()]
        check(header['version'] == 3 and header['cwd'] == '/pi-i7', 'version')
        if name in ('fork', 'cut'):
            ends = [e['id'] for e in rows if e['type'] == 'message' and e['message']['role'] == 'assistant'
                    and blocks(e['message'])[0] in (['left', 'right'] if name == 'fork' else ['left'])]
        else:
            ends = [rows[-1]['id']]
        check(len(ends) == (2 if name == 'fork' else 1), 'authorized cuts')
        ui = ' '.join(b for e in rows if e['type'] == 'message' for b in blocks(e['message']))
        sources[header['id']] = dict(size=len(raw.split(b'\n', 1)[1]), raw=raw.decode(), ui=ui,
                                     cuts={end: project(rows, end) for end in ends})
    check(len(sources) == len(CASES), 'distinct files')
    return sources


def selected(s, word, arm):
    if arm == 'P':
        return True
    if arm == 'N':
        # Registered vocabulary cannot match a UUID or the virtual cwd. D is
        # two tokens in the native selector, not an exact two-block query.
        return all(t in s['ui'].lower() for t in word.split())
    if arm == 'R':
        return word in s['raw']
    return json.dumps(word)[1:-1] in s['raw'] or (arm == 'G' and '\\u' in s['raw'])


def positions(sources, word):
    out = {}
    for session, source in sources.items():
        for end, path in source['cuts'].items():
            for i, row in enumerate(path):
                if row['role'] != 'user' or not any(word in b for b in row['blocks']):
                    continue
                result = [path[i-1] if i else None, row, path[i+1] if i+1 < len(path) else None]
                payload = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode()
                out[session + ':' + end + ':' + row['id']] = sha256(payload).hexdigest()
    return out


def compare_files(world):
    data = world['data']
    source = files(data['padding'])
    total = sum(v['size'] for v in source.values())
    check(total == data['listBytes'], 'source bytes')
    proof = {(r['label'], r['arm']): r for r in world['proof']}
    check(len(proof) == len(WORDS)*len(ARMS), 'design')
    cold_open = 0
    for row in data['rows']:
        label = row['label']
        word = WORDS[label]
        truth = positions(source, word)
        needed = {k.split(':')[0] for k in truth}
        unique = {(k.split(':')[0], k.split(':')[2]) for k in truth}
        check((len(needed), len(unique), len(truth)) == (row['sessions'], row['entries'], row['positions']), 'matches')
        cold_open += sum(source[k.split(':')[0]]['size'] for k in truth)
        for arm in ARMS:
            observed = proof[label, arm]
            candidates = {k for k, f in source.items() if selected(f, word, arm)}
            check(set(observed['selected']) == candidates, 'prefilter ' + label + arm)
            gold = {k: h for k, h in truth.items() if k.split(':')[0] in candidates}
            check(dict(observed['checks']) == gold and len(observed['checks']) == len(gold), 'neighborhood')
            parsed = sum(source[k]['size'] for k in candidates)
            cuts = sum(len(source[k]['cuts']) for k in candidates)
            want = dict(files=len(candidates), excluded=len(needed-candidates), unnecessary=len(candidates-needed),
                        correct=len(gold), missed=len(truth)-len(gold), extra=0,
                        scanned=13 + (len(candidates) if arm == 'N' else 0),
                        bytes=total + (parsed if arm == 'N' else 0),
                        parsed=len(candidates) + (13 if arm == 'N' else 0),
                        parseBytes=parsed + (total if arm == 'N' else 0), cuts=cuts)
            check(row['methods'][arm] == want, 'meters ' + label + arm)
    check(data['opens']['bytes'] == cold_open, 'cold opens')
    verify_world(data)


def verify_world(data):
    rows = data['rows']
    check([r['label'] for r in rows] == list(WORDS), 'words')
    check([(r['sessions'], r['entries'], r['positions']) for r in rows] ==
          [(6, 7, 8), (1, 1, 1), (12, 12, 13), (1, 1, 1), (0, 0, 0)], 'script truth')
    check(data['native'] == dict(files=13, cuts=14, locations=23), 'native routes')
    check([t['kind'] for t in data['twins']] == ['refs', 'indexed'] and
          all(t['equalInputs'] and not t['identicalOrigin'] for t in data['twins']), 'twin observations')
    check(data['opens']['cuts'] == data['opens']['scanned'] == 23, 'open count')
    check(data['batch'] == dict(scanned=13, bytes=data['listBytes'], parsed=13, parseBytes=data['listBytes'], cuts=14), 'batch')
    for arm, score in zip(ARMS, [23, 21, 21, 22, 23]):
        check(sum(r['methods'][arm]['correct'] for r in rows) == score, arm)
        check(all(r['methods'][arm]['extra'] == 0 for r in rows), 'extra')
    for k in data['batch']:
        check(data['all'][k] == data['batch'][k]*5, 'cold aggregation')
        check(data['warm'][k] == sum(r['methods']['N'][k] for r in rows) - (data['batch'][k]*4 if k != 'cuts' else 0), 'warm')


def verify():
    report = json.loads((ROOT / 'experiments/data/v1.10/i7.json').read_bytes())
    for file, sha in report['hashes'].items():
        check(sha256((ROOT / file).read_bytes()).hexdigest() == sha, file)
    check([w['padding'] for w in report['worlds']] == [0, 128], 'scale')
    for w in report['worlds']:
        verify_world(w)
        print('positions by method', {a: sum(r['methods'][a]['correct'] for r in w['rows']) for a in ARMS})
    prior = json.loads((ROOT / 'experiments/data/v1.10/i6.json').read_bytes())
    kinds = Counter(('uniqueResend' if r['users'] == 2 else 'repeatedWithOrigin' if r['oldOrigin'] else 'repeatedMissingOrigin')
                    for r in prior['retry'])
    check(kinds == report['earlier'], 'I6 preexisting cases')
    print('Full file comparisons run inside audit_i7.mjs before cleanup.')


if __name__ == '__main__':
    if sys.argv[1:] == ['--files']:
        for batch in json.load(sys.stdin):
            compare_files(batch)
        print('OK')
    else:
        verify()
