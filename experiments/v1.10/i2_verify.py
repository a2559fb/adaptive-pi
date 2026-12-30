"""Independently reconstruct pooled results, including the two text-only wire formats."""
from collections import Counter
import hashlib
import json
import re
import sqlite3
import subprocess

from i1_verify import DATA, ROOT, STOP, check, eligible, units

PATH = 'ref-' + '0' * 24 + '.txt'  # Length only. Real addresses are ephemeral.


def dump(obj):
    return json.dumps(obj, separators=(',', ':'), ensure_ascii=False)


def length(text):
    return len(text.encode())


def parts(s):
    tokens = []
    for word in re.findall(r'[A-Za-z0-9][A-Za-z0-9_./:-]*', s):
        tokens.extend(p for p in re.split(r'[_./:-]+', word.lower()) if len(p) >= 2 and p not in STOP
                      and not (p.isdigit() and len(p) < 3))
    for han in re.findall(r'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+', s):
        tokens.extend(han[i:i + 2] for i in range(max(1, len(han) - 1)))
    return list(dict.fromkeys(tokens))


def corpus(ref):
    for path in ['DESIGN.md', 'README.md', 'docs/v1.9-plan.md']:
        text = subprocess.check_output(['git', 'show', f'{ref}:{path}'], cwd=ROOT).decode()
        for body in re.split(r'(?=^#{2,3} )', text, flags=re.M):
            if re.match(r'^#{2,3} ', body) and 600 <= units(body.strip()) <= 3800:
                terms = re.findall(r'`([A-Za-z][A-Za-z0-9_./:-]{3,39})`', body)
                yield body.strip(), list(dict.fromkeys(t for t in terms if eligible(t)))


def record(s, i, body):
    rid = ('journal:' if s == 'J' else '') + f'00000000-0000-4000-8000-{i+1:012d}'
    rec = dict(id=rid, kind='semantic' if s == 'M' else 'episodic', source=dict(type='user'),
               scope=dict(projectId='fixture', sessionId='past', allowedProviders=['local']),
               evidenceRefs=[], createdAt=1700000000000 + i, status='active', epistemicStatus='reported')
    if s == 'J':
        rec['source'].update(actorId='session-journal:user', eventRef=f'msg:past:user:{i+1}')
        rec['evidenceRefs'] = [rid]
    prefix = body.encode('utf-16-le')[:2 * (517 if s == 'M' else 317)].decode('utf-16-le') + '...'
    hit = dict(rec, snippet=prefix)
    rec['content'] = body
    if s == 'J':
        rec['metadata'] = dict(journalEntry=True, sourceActor='user', contentHash='0' * 32)
    return hit, dict(record=rec, links=[], revisions=[])


def costs(calls):
    # Only the messages added by tool calls and results. Batch the reads, never the initial search.
    compact = 0
    chat, responses = [], []
    for i, (name, args, result) in enumerate(calls):
        cid = f'call_{i:019d}'
        compact += length(dump(dict(name=name, arguments=args))) + length(result)
        action = dict(name=name, arguments=dump(args))
        chat.append(dict(role='assistant', content=None, tool_calls=[dict(id=cid, type='function', function=action)]))
        chat.append(dict(role='tool', content=result, tool_call_id=cid))
        responses.append(dict(type='function_call', call_id=cid, status='completed', **action))
        responses.append(dict(type='function_call_output', call_id=cid, output=result))
    batched = chat[:2]
    if len(chat) > 2:
        batched.append(dict(role='assistant', content=None, tool_calls=[v['tool_calls'][0] for v in chat[2::2]]))
        batched.extend(chat[3::2])
    return compact, length(dump(chat)), length(dump(responses)), length(dump(batched))


def ranges(missing, lines, mode):
    runs = []
    for n in missing:
        if runs and (mode == 'span' or n == runs[-1][1] + 1):
            runs[-1][1] = n
        else:
            runs.append([n, n])
    result = []
    for lo, hi in runs:
        text = '\n'.join(lines[lo-1:hi])
        if hi < len(lines):
            text += f'\n\n[{len(lines)-hi} more lines in file. Use offset={hi+1} to continue.]'
        result.append(('read', dict(path=PATH, offset=lo, limit=hi-lo+1), text))
    return result


def verify(s, corpus_rows, original, wire):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE VIRTUAL TABLE corpus USING fts5(idx UNINDEXED, body, kind, project' +
               (', resource' if s == 'M' else '') + ')')
    for i, (body, _) in enumerate(corpus_rows):
        values = [i, body + ' ' + ' '.join(parts(body)), 'semantic' if s == 'M' else 'user', 'fixture']
        if s == 'M':
            values.append('')
        db.execute('INSERT INTO corpus VALUES (' + ','.join('?' for _ in values) + ')', values)
    queries = list(dict.fromkeys(q for _, terms in corpus_rows for q in terms))
    stats, totals = Counter(), Counter()
    seen, searched = set(), set()
    for q in queries:
        expr = ' OR '.join(f'"{p}"' for p in parts(q))
        pool = [r[0] for r in db.execute('SELECT idx FROM corpus WHERE corpus MATCH ? ORDER BY bm25(corpus), idx DESC', (expr,))]
        shown = pool[:8]
        stats['hits'] += len(shown)
        stats['wide_hits'] += len(pool)
        for i, (body, terms) in enumerate(corpus_rows):
            if q not in body:
                continue
            stats['literal'] += 1
            stats['outside_fts'] += i not in pool
            stats['below_limit'] += i in pool and i not in shown
            if q in terms:
                stats['anchors'] += i in shown
                stats['repeated'] += i in shown and len([l for l in body.split('\n') if q in l]) > 1
        truncated = s == 'M' and len(pool) > 8
        diag = dict(indexRevision=f'rev-{len(corpus_rows)}', returnedCount=len(shown),
                    newResultCount=len(set(shown)-seen), truncated=truncated, searchStatus='matched')
        if q.lower() in searched:
            diag['repeatedQuery'] = True
        seen.update(shown)
        searched.add(q.lower())
        views = {k: [] for k in 'PANG'}
        target = None
        for i in shown:
            body = corpus_rows[i][0]
            p, full = record(s, i, body)
            a = n = g = p
            lines = body.split('\n')
            loc = [j+1 for j, line in enumerate(lines) if q in line]
            if loc:
                stats['exact'] += 1
                stats['listed'] += min(len(loc), 16)
                stats['other_lines'] += min(len(loc), 16) - 1
                a = dict(p, location=dict(path=PATH, line=loc[0]))
                n = dict(a, location=a['location'].copy())
                if len(loc) > 1:
                    n['location']['also'] = loc[1:16]
                if len(loc) > 16:
                    n['location']['omitted'] = len(loc) - 16
                missing = [j for j in loc[:16] if j > p['snippet'].count('\n')]
                g = dict(n, excerpts=[[j, lines[j-1]] for j in missing]) if missing else n
                if target is None:
                    target = {'F': [('memory_read', dict(id=p['id']), dump(full))], 'D': [('read', dict(path=PATH), body)],
                              'lines': ranges(missing, lines, 'lines'), 'span': ranges(missing, lines, 'span')}
                else:
                    stats['other_bytes'] += length(dump(g)) - length(dump(n))
            for arm, item in zip('PANG', [p, a, n, g]):
                views[arm].append(item)
        check(target is not None, 'missing selected record')
        exchanges = {k: [('memory_search', dict(query=q), dump(dict(hits=h, totalReturned=len(h), truncated=truncated,
                                                                   diagnostics=diag)))] for k, h in views.items()}
        for key, actions in target.items():
            exchanges[key] = exchanges[{'F': 'P', 'D': 'A'}.get(key, 'N')] + actions
            stats[key + '_calls'] += len(actions)
        for arm, calls in exchanges.items():
            measures = costs(calls)
            for group in ['all', 'single' if len(shown) == 1 else 'multiple']:
                for fmt, num in zip(['compact', 'chat', 'responses'], measures):
                    totals[group, fmt, arm] += num
                if arm == 'lines':
                    totals[group, 'chat', 'batched'] += measures[3]
                    totals[group, 'compact', 'batched'] += measures[0]
                    totals[group, 'responses', 'batched'] += measures[2]
    db.close()
    for key in ['hits', 'exact', 'other_lines']:
        check(stats[key] == original['search']['all'][key], (s, key))
    for k in ['anchors', 'repeated']:
        check(stats[k] == original['diagnostic'][k]['primary'], (s, k))
    check(stats['wide_hits'] == original['diagnostic']['expandedHits'], s)
    check(stats['outside_fts'] == original['diagnostic']['literal']['neither'], s)
    check(stats['below_limit'] == original['diagnostic']['literal']['expanded_only'], s)
    check(stats['other_bytes'] == original['read']['G_other_records_bytes'], s)
    for key in ['lines', 'span', 'F', 'D']:
        check(stats[key + '_calls'] == original['read']['extra_calls'][key], (s, key))
        check(totals['all', 'compact', key] == original['read']['total_bytes'][key], (s, key, totals['all', 'compact', key]))
    for (group, fmt, arm), value in totals.items():
        if arm == 'F':
            continue
        wanted = wire[group][fmt]['bytes'][arm]
        check(value == wanted, (s, group, fmt, arm, value, wanted))
    print(s, len(queries), 'queries', dict(stats))


def main():
    primary = json.loads((DATA / 'i2.json').read_bytes())
    control = json.loads((DATA / 'i2-controls.json').read_bytes())
    for packet in [primary, control]:
        for path, expected in packet['hashes'].items():
            check(hashlib.sha256((ROOT / path).read_bytes()).hexdigest() == expected, path)
    data = list(corpus(primary['reference']))
    check(len(data) == 39, 'corpus')
    for s in ['M', 'J']:
        verify(s, data, primary['sources'][s], control['sources'][s])


if __name__ == '__main__':
    main()
