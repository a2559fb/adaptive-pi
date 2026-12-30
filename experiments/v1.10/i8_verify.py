"""Replay actual Pi JSONL declarations, visible calls and synthetic source trees."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
ARMS = ('P', 'H', 'D', 'L', 'T0', 'T')
PATHS = ('idle', 'ordinary', 'try', 'via')
QUERIES = ('session', 'prior conversation', 'project memory', '历史记录', 'opalharbor')


def check(flag, label):
    if not flag:
        raise ValueError(label)


def dump(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def size(obj):
    return len(dump(obj).encode())


def messages(pairs):
    if not pairs:
        return dict(chat=0, responses=0)
    chat, responses = [], []
    for n, (name, args, body) in enumerate(pairs):
        cid = f'call_{n:019d}'
        action = dict(name=name, arguments=dump(args))
        chat.append(dict(role='assistant', content=None, tool_calls=[dict(id=cid, type='function', function=action)]))
        chat.append(dict(role='tool', content=body, tool_call_id=cid))
        responses.append(dict(type='function_call', call_id=cid, status='completed', **action))
        responses.append(dict(type='function_call_output', call_id=cid, output=body))
    return dict(chat=size(chat), responses=size(responses))


def file_in(folder):
    [file] = folder.glob('*.jsonl')
    return file.read_bytes()


def check_source(raw):
    events = [json.loads(line) for line in raw.splitlines()[1:]]
    check(len(events) == 7, 'fixture shape')
    start, previous, hidden, edit, x, left, right = events
    check(start['message']['role'] == 'user' and previous['message']['role'] == 'assistant', 'initial pair')
    check(edit['type'] == 'context_edit' and edit['targetId'] == hidden['id'] and edit['replacement'] is None, 'omission')
    check(x['parentId'] == edit['id'] and right['parentId'] == x['id'] == left['parentId'], 'shared prompt')
    check(x['message']['role'] == 'user' and 'opalharbor' in x['message']['content'], 'source')
    return [[dict(role=e['message']['role'], blocks=[e['message']['content']] if isinstance(e['message']['content'], str)
                  else [b['text'] for b in e['message']['content']]) for e in (previous, x, next_item)] for next_item in (left, right)]


def additive():
    # before_agent_start returns a run-only system override. The SDK stores
    # the underlying sections, not the extension's unchanged extra text.
    source = (ROOT / 'src/extension.ts').read_text()
    body = source.split('export const DEFAULT_ADDITIVE_PROMPT = [', 1)[1].split('].join(', 1)[0]
    return '\n'.join(json.loads(line.strip().rstrip(',')) for line in body.splitlines() if line.strip())


def check_files(row, index):
    folder = Path.cwd() / f'case-{index:02d}'
    source = file_in(folder / 'sources')
    truth = check_source(source)
    check(row['bytes'] == len(source.split(b'\n', 1)[1]) * row['scanned'], 'source bytes')
    header, *events = [json.loads(line) for line in file_in(folder / 'roots').splitlines()]
    check(header['cwd'] == str(folder / 'project'), 'project')
    turns = [e['message'] for e in events if e['type'] == 'message']
    tools, sections, calls, pairs, frames, refs, outputs = {}, {}, {}, [], [], [], []
    user = None
    for m in turns:
        role = m['role']
        if role == 'system':
            check(not m['content'], 'system override')
            for t in m.get('toolsRemoved', []):
                del tools[t['name']]
            for t in m.get('toolsAdded', []):
                tools[t['name']] = {k: t[k] for k in ('name', 'description', 'parameters')}
            for k, v in m.get('sections', {}).items():
                if v is None:
                    sections.pop(k, None)
                else:
                    sections[k] = v
        elif role == 'user':
            user = m['content'][0]['text']
        elif role == 'assistant':
            system = '\n\n'.join(s for s in sections.values() if s) + '\n\n' + additive()
            system = system.replace(str(ROOT / 'node_modules')+'/', '<ENV0_repository_checkout_placeholder>/node_modules/')
            system = re.sub(r'\d{4}-\d\d-\d\d', '<DATE>', system.replace(str(folder), '<ROOT>'))
            active = list(tools.values())
            frames.append(dict(lookup='history_search' in tools, read='history_read' in tools, catalog='tool_search' in tools,
                               system=len(system.encode()), tools=size(active), first=size(dict(system=system, tools=active, user=user))))
            for block in m['content']:
                if block['type'] != 'toolCall':
                    continue
                name, args = block['name'], block['arguments']
                check(name in tools and set(args) <= set(tools[name]['parameters']['properties']), 'undeclared operation')
                if name == 'history_read':
                    check(args == {'ref': refs[len(outputs)]}, 'non-visible or reordered address')
                else:
                    check(args == {'query': row['phrase'] if name == 'tool_search' else 'opalharbor'}, 'search input')
                calls[block['id']] = (name, args)
        elif role == 'toolResult':
            name, args = calls.pop(m['toolCallId'])
            check(m['toolName'] == name and not m['isError'], 'pair')
            text = '\n'.join(c['text'] for c in m['content'])
            check('hiddenreef' not in text, 'hidden user')
            if name == 'memory_search':
                check(json.loads(text)['hits'] == [], 'native baseline')
            elif name == 'history_search':
                refs = [p['ref'] for p in json.loads(text)['locations']]
                check(len(set(refs)) == 2 and all(len(r) == 24 for r in refs), 'visible positions')
            elif name == 'history_read':
                outputs.append(json.loads(text)['messages'])
            pairs.append((name, args, text))
    check(not calls and row['calls'] == [p[0] for p in pairs], 'actions')
    check(frames == row['frames'] + [row['same'], row['reopened']], 'persisted loadout')
    check(messages(pairs) == row['actionBytes'], 'action bytes')
    check(outputs == (truth if row['result'] == 'opened' else []), 'both sides')
    check(row['disk'] == dict(address=bool(refs), body=bool(outputs)), 'retained content')


def verify(data, files):
    rows = data['rows']
    cases = [(a, p, 'history') for a, p in product(ARMS, PATHS)] + [('T', 'try', q) for q in QUERIES]
    check([(r['arm'], r['path'], r['phrase']) for r in rows] == cases, 'design')
    for i, row in enumerate(rows):
        if files:
            check_files(row, i)
        frames = row['frames']
        check(len(frames) == len(row['calls'])+1 <= 6, 'budget')
        check(sum(f['tools'] for f in frames) == row['declarationBytes'], 'declaration bytes')
        check(row['searches'] == row['calls'].count('history_search'), 'history searches')
        check(row['reads'] == row['calls'].count('history_read'), 'history reads')
        check(row['scanned'] == row['reads']+row['searches'], 'history scans')
        for f, action in zip(frames, row['calls']):
            if action != 'memory_search':
                check(f[{'history_search':'lookup', 'history_read':'read', 'tool_search':'catalog'}[action]], 'visible')
        check(not row['deliveredAfterWithdrawal'] and len(row['prior']) == 2, 'withdrawal barrier')
    if not files:
        for path, expected in data['hashes'].items():
            check(sha256((ROOT / path).read_bytes()).hexdigest() == expected, path)
        print('29 paths:', dict(Counter(r['result'] for r in rows)))
        print('File, source, argument, declaration and wire checks run during audit_i8.mjs.')


if __name__ == '__main__':
    if sys.argv[1:] == ['--files']:
        verify(json.load(sys.stdin), True)
        print('OK')
    else:
        verify(json.loads((ROOT / 'experiments/data/v1.10/i8.json').read_bytes()), False)
