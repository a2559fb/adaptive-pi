"""Rebuild I3 from Git, Python FTS5 and I2's independent text encoders (no Node)."""
from collections import Counter
import hashlib
import json
import sqlite3

from i1_verify import DATA, ROOT, check
from i2_verify import PATH, corpus, costs, dump, parts, ranges, record

TAG = 'x' * 16
FORMATS = ('compact', 'chat', 'responses')


def rebuild(source, docs):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE VIRTUAL TABLE docs USING fts5(seq UNINDEXED, text, kind, project' +
               (', resource' if source == 'M' else '') + ')')
    for i, (body, _) in enumerate(docs):
        fields = [i, body + ' ' + ' '.join(parts(body)), 'semantic' if source == 'M' else 'user', 'fixture']
        if source == 'M':
            fields.append('')
        db.execute('INSERT INTO docs VALUES (' + ','.join('?' for _ in fields) + ')', fields)
    seen, searched = set(), set()
    for term in dict.fromkeys(q for _, words in docs for q in words):
        expr = ' OR '.join(f'"{p}"' for p in parts(term))
        result = [r[0] for r in db.execute('SELECT seq FROM docs WHERE docs MATCH ? ORDER BY bm25(docs), seq DESC', (expr,))]
        clipped = source == 'M' and len(result) > 8
        result = result[:8]
        diag = dict(indexRevision='rev-39', returnedCount=len(result), newResultCount=len(set(result) - seen),
                    truncated=clipped, searchStatus='matched')
        if term.lower() in searched:
            diag['repeatedQuery'] = True
        searched.add(term.lower())
        seen.update(result)
        screens = {k: [] for k in 'PNOVB'}
        addressed, lines = 0, 0
        follow = None
        for i in result:
            text = docs[i][0]
            p, full = record(source, i, text)
            rows = text.split('\n')
            nums = [n for n, row in enumerate(rows, 1) if term in row]
            if not nums:
                for screen in screens.values():
                    screen.append(p)
                continue
            addressed += 1
            lines += min(len(nums), 16)
            loc = {'line': nums[0]}
            if len(nums) > 1:
                loc['also'] = nums[1:16]
            if len(nums) > 16:
                loc['omitted'] = len(nums) - 16
            screens['P'].append(p)
            screens['N'].append(dict(p, location=dict(loc, path=PATH)))
            screens['O'].append(dict(p, location=dict(loc, ref=TAG)))
            for arm in ('B', 'V'):
                screens[arm].append(dict(p, location=loc))
            if follow is None:
                missing = [n for n in nums[:16] if n > p['snippet'].count('\n')]
                follow = ranges(missing, rows, 'lines')
                rid = p['id']
                fallback = costs([('memory_read', {'id': rid}, dump(full))])[0]
        check(follow is not None, 'no exact match')
        item = Counter(queries=1, addresses=addressed, verified_per_arm=lines, reads=len(follow), fallback_bytes=fallback)
        for arm, hits in screens.items():
            screen = dict(hits=hits, totalReturned=len(hits), truncated=clipped, diagnostics=diag)
            if arm == 'V':
                screen['view'] = TAG
            actions = [('memory_search', dict(query=term), dump(screen))]
            for fmt, size in zip(FORMATS, costs(actions)):
                item[fmt, 'search', arm] = size
            if arm == 'P':
                continue
            if arm == 'N':
                actions.extend(follow)
            else:
                args = {'O': dict(ref=TAG), 'V': dict(id=rid, view=TAG), 'B': dict(id=rid)}[arm]
                for _, a, text in follow:
                    actions.append(('memory_read', dict(args, offset=a['offset'], limit=a['limit']), text))
            for fmt, size in zip(FORMATS, costs(actions)):
                item[fmt, 'lines', arm] = size
        for fmt in FORMATS:
            escaped = 0 if fmt == 'compact' else 4
            for phase in ('search', 'lines'):
                delta = item[fmt, phase, 'V'] - item[fmt, phase, 'O']
                expected = 26 + escaped - (25 + escaped) * addressed
                if phase == 'lines':
                    expected += (len(rid) + 9 + escaped) * len(follow)
                check(delta == expected, (source, fmt, phase, 'label and id decomposition'))
                item[fmt, phase, 'V_smaller' if delta < 0 else 'V_larger' if delta > 0 else 'equal'] += 1
        yield item
    db.close()


def verify_source(source, docs, archived, extra):
    groups = {k: Counter() for k in ('one', 'many', 'all')}
    for item in rebuild(source, docs):
        groups['one' if item['addresses'] == 1 else 'many'].update(item)
        groups['all'].update(item)
    for group, total in groups.items():
        base = archived[group]
        for k in ['queries', 'addresses', 'verified_per_arm', 'reads', 'fallback_bytes']:
            check(total[k] == base[k], (source, group, k))
        for phase in ['search', 'lines']:
            n = total['queries'] + (total['reads'] if phase == 'lines' else 0)
            check(base['extra_if_declarations_repeat'][phase] == extra * n, 'declaration sensitivity')
            for f in FORMATS:
                entry = base[f][phase]
                for k in ['V_larger', 'equal', 'V_smaller']:
                    check(total[f, phase, k] == entry[k], (source, group, f, phase, k))
                for arm in ('PNOVB' if phase == 'search' else 'NOVB'):
                    check(total[f, phase, arm] == entry['bytes'][arm], (source, group, f, phase, arm))
                check(total[f, phase, 'V'] - total[f, phase, 'O'] == entry['V_minus_O'], 'difference')
        for arm in 'NOVB':
            check(total['compact', 'lines', arm] + total['fallback_bytes'] == base['compact']['after_full'][arm], 'fallback')
    print(source, groups['all']['queries'], 'queries;', groups['all']['reads'], 'reads; all groups, formats and ID deltas match')


def main():
    data = json.loads((DATA / 'i3.json').read_bytes())
    control = json.loads((DATA / 'i3-controls.json').read_bytes())
    for packet in (data, control):
        for path, expected in packet['hashes'].items():
            check(hashlib.sha256((ROOT / path).read_bytes()).hexdigest() == expected, path)
    host = data['host']
    idle = host['idle']
    extra = idle['extended']['tools'] - idle['native']['tools']
    check(extra == idle['extended']['first'] - idle['native']['first'], 'idle delta')
    docs = list(corpus(data['reference']))
    check(len(docs) == 39, 'corpus')
    for source in ('M', 'J'):
        verify_source(source, docs, data['sources'][source], extra)
        b = data['controls'][source]
        n = len(set(b['transitions']))
        check(b['rejected'] == dict(search_emit=n, before_open=2*n, read_emit=2*n), 'boundary denominators')
    # Sanity checks on the reported host observations, not a second host implementation.
    cases = {(r['source'], r['telemetry_index']) for r in host['rows']}
    check(cases == {(s, flag) for s in ['M', 'J', 'J+'] for flag in [True, False]}, 'design')
    for row in host['rows']:
        check(len(row['edges']) == 2, 'pairs')
        for edge in row['edges']:
            check(edge['revision'] == sum(edge[k] for k in ['root', 'journal', 'other', 'unexplained']), 'witness balance')
            check(edge['strict'] == (edge['revision'] == edge['deletion'] == 0), 'strict')
            check(edge['witnessed'] == edge['both_ranges'], 'range agreement')
    check(len(host['rows']) == 6 and host['counts'] == dict(sessions=18, frames=50, actions=32,
          receipts=32, native_reads=18, fresh_session_reads=6), 'primary host counts')
    rows = control['rows']
    check(control['replicated'] and len(rows) == 8, 'missing uninstrumented replication')
    for flag in (True, False):
        group = sorted((r for r in rows if r['telemetry_index'] == flag), key=lambda r: r['gap'])
        check([r['gap'] for r in group] == list(range(4)), 'replication design')
        for gap, r in enumerate(group):
            check(r['delta'] == gap * flag and r['frames'] == 3 + gap, 'visible revision')
            check(r['actions'] == r['receipts'] == [3, 3, 4, 5][gap], 'actions')
            check(r['root_events'] == r['root_observations'] == r['frames'] * flag, 'observations')
            check(r['other_observations'] == 0 and r['memory_events'] == r['actions'] * flag, 'events')
    print('Host and control denominators consistent; declaration increment', extra)


if __name__ == '__main__':
    main()
