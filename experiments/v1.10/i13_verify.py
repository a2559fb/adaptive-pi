"""Read serial SDK evidence independently. No clock, span sorting or text-based joins."""
from collections import Counter
import csv
import gzip
from io import StringIO
import json

from i12_sandbox import check

NAMES = 'ok unknown reject lost early cut abort wire gap agent both again read'.split()
PAIRS = [(n, s) for n in NAMES for s in (['P', 'VA', 'VB'] + ['VX'] * (n in NAMES[-4:]))] + [('noRoute', 'V')]
MODEL = dict(A='local-left/shared', B='local-right/shared', V='local-menu/auto')
CODE = {v: k for k, v in MODEL.items()}
LABEL = [7, 3, 4, 2, 16]
USAGE = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']
RAW = dict(prompt_tokens=13, completion_tokens=3, total_tokens=16,
           prompt_tokens_details=dict(cached_tokens=4, cache_write_tokens=2))
# Independent specification of the scripted wire attempts. None means no status.
WIRE = dict(early=[[]], reject=[[400]], lost=[[None]], gap=[[None, 200]], wire=[[503, 200]],
            agent=[[503], [200]], both=[[503, 503], [200]], again=[[200], [200]], read=[[200], [200]], noRoute=[])


def state(stop):
    return {'stop': 'completed', 'toolUse': 'completed', 'error': 'failed', 'aborted': 'cancelled'}[stop]


def fields(usage, keys=USAGE):
    return [usage[k] for k in keys]


def profile(event, message_only=False):
    u = event.get('usage')
    if u is not None:
        check(fields(u) == LABEL, 'accounted cache split')
    meta = event.get('metadata', {})
    if not message_only:
        check(meta['controlVersion'] == 1 and bool(meta.get('usageIncomplete')) == (u is None), 'completion evidence')
        check(meta['usageSource'] == ('unknown' if u is None else 'message_end'), 'receipt provenance')
    return dict(resource=CODE[event['resourceId']], status=event['status'], total=16 if u else None,
                missing=meta.get('missingMessageEnd'))


def trace_check(record, session, selected, results, calls):
    trace = list(map(json.loads, record['trace'].splitlines()))
    check(all(r['taskId'] == session == r['metadata']['sessionId'] for r in trace), 'task identity')
    roots = [r for r in trace if r['type'] == 'root_inference']
    actions = [r for r in trace if r['type'] == 'action']
    check(len(trace) == len(roots) + len(actions), 'unexpected trace type')
    check(len(results) == len(actions) == len(calls) == int(record['name'] == 'read'), 'read count')
    action = None
    if actions:
        m, call, result = actions[0]['metadata'], calls[0], results[0]['message']
        check(call['id'] == m['toolCallId'] == result['toolCallId'] == 'local-call' and
              call['name'] == m['toolName'] == result['toolName'] == 'read' and
              call['arguments'] == {'path': 'source.txt'}, 'read pairing')
        check(not result['isError'] and result['content'] == [dict(type='text', text='thistle')] and
              m['executed'] and actions[0]['status'] == 'completed', 'read effect')
        check(m['actorResourceId'] == actions[0]['resourceId'] == m['controllerId'] == m['finalControllerId'] == selected
              and not m['controlChanged'] and m['controlVersion'] == m['finalControlVersion'] == 1, 'action control')
        action = CODE[m['controllerId']]
    stats = record['summary']
    check({r['resourceId'] for r in roots} == set(stats), 'summary keys')
    for key, totals in stats.items():
        group = [r for r in roots if r['resourceId'] == key]
        freq = Counter(r['status'] for r in group)
        check(len(group) == totals['requests'] and all(totals[s] == freq[s] for s in
              ('completed', 'cancelled', 'failed', 'timeout')), 'summary states')
        missing = sum('usage' not in r or bool(r['metadata'].get('usageIncomplete')) for r in group)
        check(totals['missingUsageEvents'] == missing, 'missing summary')
        for field in USAGE:
            check(totals['usage'].get(field, 0) == sum(r.get('usage', {}).get(field, 0) for r in group), 'summary labels')
    return [profile(r) for r in roots], len(roots) - len({r['spanId'] for r in roots}), action


def snapshot(actual, session, prior, active):
    check(actual['taskId'] == session and actual['limits'] == {'maxConcurrency': 1}, 'tracker setup')
    check(actual['reservedRequests'] == int(active) and actual['agentsSpawned'] == actual['childRequests'] == 0,
          'reservation count')
    check(actual['rootRequests'] == len(prior), 'settled root count')
    check(set(actual['byResource']) == {MODEL[p['resource']] for p in prior}, 'charged resources')
    for key, snapshot_row in [(None, actual), *actual['byResource'].items()]:
        group = [p for p in prior if key is None or MODEL[p['resource']] == key]
        known = sum(p['total'] is not None for p in group)
        check(snapshot_row['requests'] == len(group) and snapshot_row['totalTokens'] == 16 * known and
              snapshot_row['nonCachedTokens'] == 12 * known and snapshot_row['unknownTokenEvents'] == len(group)-known,
              'per-resource accounting')


def shadow_check(shadow, session, selected, frames):
    check(shadow['control'] == dict(taskId=session, activeControllerId=selected, controlVersion=1,
                                    inTransition=False, recoveryCount=0, recoveryLimit=1, updatedAt=0), 'shadow controller')
    books = shadow['records']
    check(set(books) == set('SHDE') and all(len(b) == len(frames) for b in books.values()), 'shadow count')
    results = {'E': [profile(e, True) for e in books['E']]}
    for arm in 'SHD':
        prior = results[arm] = []
        spans = set()
        for row, f in zip(books[arm], frames, strict=True):
            choice = {'S': CODE[selected], 'H': f['previous'] or CODE[selected], 'D': f['prepared']}[arm]
            event = row['event']
            check(event['spanId'] == row['span'] and event['spanId'] not in spans, 'shadow span')
            spans.add(row['span'])
            check(row['id'] == event['resourceId'] == MODEL[choice], 'resource on admission and settlement')
            snapshot(row['admitted'], session, prior, True)
            prior.append(profile(event))
            snapshot(row['after'], session, prior, False)
    return results


def events_check(record, selected, replies, results):
    """Require the actual callback order, including omission and failure paths."""
    name, selection = record['name'], record['selection']
    virtual, watched = selection != 'P', record['mode'] == 'W'
    auto = name in ('agent', 'both')
    script = WIRE.get(name, [[200]])
    events = iter(record['events'])

    def take(kind):
        event = next(events, {})
        check(event.get('type') == kind and event.get('selected', selected) == selected, 'expected ' + kind)
        return event

    frames = []
    for n, entry in enumerate(replies):
        msg = entry['message']
        refusal = name == 'noRoute'
        if virtual:
            reason = 'retry' if n and auto else 'continuation' if n and name == 'read' else 'user'
            check(take('route')['reason'] == reason, 'route reason')
        known = False
        target = selected
        if refusal:
            stop = 'error'
        else:
            prepared = CODE[take('prepared')['target']] if watched else None
            take('context')
            header = take('headers')
            last = CODE.get(header.get('last'))
            check(header.get('last') == (MODEL[frames[-1]['actual']] if virtual and n and not auto else None),
                  'previous successful reply')
            adapter = take('adapter')
            target = adapter['provider'] + '/' + adapter['model']
            check(CODE[target] == ('B' if selection == 'VB' or (selection == 'VX' and n) else 'A'), 'physical target')
            check(adapter['retries'] == int(name in ('gap', 'wire', 'both')), 'wire retry setting')
            payload = None
            if name != 'early':
                payload = take('payload')['model']
                check(payload == 'shared', 'bare id')
            wire, responses = [], []
            for expected in script[n]:
                step = take('transport')
                check(step['provider'] == adapter['provider'] and step['status'] == expected, 'transport')
                wire.append(step['status'])
                if expected is not None:
                    responses.append(take('response')['status'])
                    check(responses[-1] == expected, 'status evidence')
            stop = 'error'
            streams = []
            if wire and wire[-1] == 200:
                streams.append(take('stream'))
                check(streams[0]['finish'] is None and 'usage' not in streams[0], 'first chunk')
                if name == 'abort':
                    take('abort')
                    stop = 'aborted'
                elif name != 'cut':
                    stop = 'toolUse' if name == 'read' and not n else 'stop'
                    streams.append(take('stream'))
                    check(streams[-1]['finish'] == ('tool_calls' if stop == 'toolUse' else 'stop') and
                          'usage' not in streams[-1], 'finish reason')
                if name not in ('unknown', 'abort'):
                    streams.append(take('stream'))
                    check(streams[-1]['usage'] == RAW and 'finish' not in streams[-1], 'raw label')
                    known = True
                check(all(e['actual'] == target and e['api'] == 'openai-completions' for e in streams), 'stream model')
            frames.append(dict(actual=CODE[target], prepared=prepared, previous=last, headers=1, payload=int(bool(payload)),
                               wire=wire, responses=responses, chunks=len(streams), stop=stop, total=16 if known else None))
        reply = take('reply')
        check(reply['actual'] == target == msg['provider'] + '/' + msg['model'] and
              reply['stop'] == msg['stopReason'] == stop, 'terminal assistant')
        check(msg['api'] == ('pi-virtual' if refusal else 'openai-completions') and
              msg['usage'] == reply['usage'], 'assistant fields')
        check(fields(msg['usage'], ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']) ==
              (LABEL if known else [0]*5), 'SDK label or placeholder')
        if stop == 'toolUse':
            check(take('tool')['id'] == 'local-call', 'call observed')
        if auto and n:
            end = take('auto_retry_end')
            check(end['attempt'] == 1 and end['success'], 'real retry success')
        turn = take('turn')
        check(turn['entry'] == entry['id'] and turn['results'] ==
              ([results[0]['id']] if stop == 'toolUse' else []), 'persisted turn identity')
        if not n and auto:
            check(take('auto_retry_start')['attempt'] == 1, 'real retry start')
        elif name == 'again' or n == len(replies)-1:
            if stop != 'aborted':
                check(take('agent_before_settle')['outcome'] == ('error' if stop == 'error' else 'completed'), 'run status')
            take('agent_settled')
    check(not list(events) and len(frames) == len(script), 'event coverage')
    return frames


def inspect(record, i):
    name, selection = PAIRS[i//2]
    mode = 'NW'[i % 2]
    check((record['name'], record['selection'], record['mode']) == (name, selection, mode), 'project order')
    head, *entries = map(json.loads, record['source'].splitlines())
    ids = [e['id'] for e in entries]
    check(head['type'] == 'session' and len(ids) == len(set(ids)) and
          [e['parentId'] for e in entries] == [None, *ids[:-1]], 'single session chain')
    selected = MODEL['A' if selection == 'P' else 'V']
    check(entries[0]['provider'] + '/' + entries[0]['modelId'] == selected and entries[1]['thinkingLevel'] == 'off',
          'session selection')
    written = [e for e in entries if e['type'] == 'message' and e['message']['role'] != 'system']
    roles = [e['message']['role'] for e in written]
    expected = {'read': ['toolResult', 'assistant'], 'again': ['user', 'assistant'],
                'agent': ['assistant'], 'both': ['assistant']}.get(name, [])
    check(roles == ['user', 'assistant'] + expected, 'session positions')
    messages = [{k: v for k, v in e['message'].items() if k not in ('timestamp', 'durationMs')} for e in written]
    check(all(m['content'] == [dict(type='text', text='single request')] for m in messages if m['role'] == 'user'),
          'fixed input')
    replies = [e for e in written if e['message']['role'] == 'assistant']
    results = [e for e in written if e['message']['role'] == 'toolResult']
    calls = [b for e in replies for b in e['message']['content'] if b['type'] == 'toolCall']
    auto = name in ('agent', 'both')
    edits = [e for e in entries if e['type'] == 'context_edit']
    check(len(edits) == int(auto) and (not auto or (edits[0]['targetId'] == replies[0]['id'] and
          edits[0]['replacement'] is None and ids.index(replies[0]['id']) < ids.index(edits[0]['id']) < ids.index(replies[1]['id']))),
          'failed reply omitted, not removed')
    frames = events_check(record, selected, replies, results)
    roots, duplicates, action = trace_check(record, head['id'], selected, results, calls)
    check(('shadow' in record) == (mode == 'W'), 'shadow isolation')
    books = shadow_check(record['shadow'], head['id'], selected, frames) if mode == 'W' else {}
    events = [{k: v for k, v in e.items() if k not in ('entry', 'results')} for e in record['events'] if e['type'] != 'prepared']
    local = [dict(entry=CODE[selected], stop=replies[0]['message']['stopReason'])] if not frames else []
    row = dict(name=name, selection=selection, auto=int(auto), action=action, local=local, frames=frames,
               duplicates=duplicates, accounts={'N': roots, **books})
    return row, events, messages, head['id']


def reconstruct(folder):
    rows, profiles, sessions, controls = [], [], set(), {}
    out = StringIO()
    writer = csv.writer(out, lineterminator='\n')
    writer.writerow('pair name selection arm position dispatch state label resource recorded counted missing exact'.split())
    for j, (name, selection) in enumerate(PAIRS):
        pair = []
        for i in (2*j, 2*j+1):
            evidence = json.loads(gzip.decompress((folder / f'{i}.json.gz').read_bytes()))
            row, events, messages, session = inspect(evidence, i)
            check(session not in sessions, 'reused session')
            sessions.add(session)
            pair.append((events, messages, row['accounts']['N'], row['duplicates'], row['action']))
        check(pair[0] == pair[1], 'observer effect')
        # Only the documented projection, not a claim about every observable byte.
        if name in ('ok', 'gap'):
            hooks = [e for e in events if e['type'] not in ('adapter', 'transport', 'route')]
            controls[name, selection] = (hooks, messages)
        for arm, receipts in row['accounts'].items():
            indices = []
            for pos, item in enumerate(receipts):
                if item not in profiles:
                    profiles.append(item)
                indices.append(profiles.index(item))
                f = row['frames'][pos] if pos < len(row['frames']) else None
                writer.writerow([j, name, selection, arm, pos, f and f['actual'], f and state(f['stop']), f and f['total'],
                                 item['resource'], item['status'], item['total'], item['missing'], exact(f, item)])
            row['accounts'][arm] = indices
        rows.append(row)
    same = [s for s in ('P', 'VA', 'VB') if controls['ok', s] == controls['gap', s]]
    def visible(s):
        return [e for e in controls['ok', s][0] if e['type'] in ('headers', 'payload')]
    return dict(study='ENV-I13', pairs_checked=len(rows), same_ok_gap=same,
                same_va_vb=visible('VA') == visible('VB'), profiles=profiles, rows=rows), out.getvalue().encode()


def exact(frame, item):
    return frame is not None and item == dict(resource=frame['actual'], status=state(frame['stop']),
                                               total=frame['total'], missing=None)
