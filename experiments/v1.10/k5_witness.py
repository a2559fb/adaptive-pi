"""Check ephemeral SDK, disk and index evidence before cleanup. Export only finite projections."""
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3

from i12_sandbox import check
from k4_replay import authorized_files, fingerprint, git, hashes
from k4_witness import lines, safe_file
from k5_replay import BASE, CONFIG, SCHEDULE, expected, same


def session(folder, label, protocol, trace):
    [file] = (folder / label).glob('*.jsonl')
    header, *entries = lines(file)
    key = header['id']
    check(header['type'] == 'session' and Path(header['cwd']) == folder / 'project', 'session origin')
    messages = [e['message'] for e in entries if e['type'] == 'message']
    frames = protocol['frames']
    check([m['role'] for m in messages] == ['system', 'user'] + ['assistant', 'toolResult'] * (len(frames)-1)
          + ['assistant'], 'message chain')
    roots = [r for r in trace if r['taskId'] == key and r['type'] == 'root_inference']
    actions = [r for r in trace if r['taskId'] == key and r['type'] == 'action']
    check(len(roots) == len(frames) == len(actions)+1 and len({r['spanId'] for r in roots}) == len(roots), 'root trace')
    calls = []
    for j, (tool, root) in enumerate(zip(frames, roots, strict=True)):
        msg = messages[2*j+2]
        check(root['status'] == 'completed' and root['resourceId'] == 'env-k5/root' and
              root['metadata']['sessionId'] == key and root['usage']['totalTokens'] == 16 and
              msg['model'] == 'root' and msg['provider'] == 'env-k5' and msg['usage']['totalTokens'] == 16,
              'root dispatch')
        [block] = msg['content']
        if tool == 'stop':
            check(j == len(frames)-1 and block['type'] == 'text' and block['text'] == 'complete' and
                  msg['stopReason'] == 'stop', 'final frame')
            continue
        result, action = messages[2*j+3], actions[j]
        meta = action['metadata']
        check(block['type'] == 'toolCall' and msg['stopReason'] == 'toolUse' and
              block['name'] == meta['toolName'] == result['toolName'] == tool and
              block['id'] == meta['toolCallId'] == result['toolCallId'] == label + str(j+1), 'action binding')
        check(meta['sessionId'] == key and meta['controllerId'] == meta['finalControllerId'] ==
              meta['actorResourceId'] == 'env-k5/root' and meta['executed'] and not meta['controlChanged'] and
              action['status'] == 'completed' and not result['isError'], 'action control')
        [value] = result['content']
        check(value['type'] == 'text', 'tool block')
        calls.append((tool, block['arguments'], value['text']))
    return key, calls


def lifecycle(trace, key, start, view, spec, protocol):
    job = start['agentId']
    check(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', job), 'work id')
    begin, end = [r for r in trace if r['type'] == 'agent' and r['agentId'] == job]
    check(begin['taskId'] == end['taskId'] == key and begin['status'] == 'running' and
          end['status'] == view['status'] and begin['metadata']['parentSessionId'] == key and
          end['metadata']['sessionId'] == view['sessionId'], 'work lifecycle')
    for field in ('agentId', 'resourceId', 'spanId', 'traceId'):
        check(begin[field] == end[field] == start[field] == view[field], 'work identity')
    meta = end['metadata']
    check(meta['workspace'] == spec['workspace'] and meta['tools'] == spec['tools'] and not meta['allowNetwork'] and
          spec['resourceId'] == end['resourceId'] and end['artifactRefs'] == view['artifacts'], 'work scope')
    check(meta['requestClaims'] == len(protocol['frames']) and end['usage'] == view['usage'] and
          bool(meta.get('usageIncomplete')) == bool(view.get('usageIncomplete')) and
          meta.get('unknownUsageRequests') == view.get('unknownUsageRequests'), 'work usage')
    if view['status'] == 'timeout':
        check(meta['timeoutMs'] == CONFIG['timeoutMs'] and end['endedAt'] - begin['startedAt'] >= CONFIG['timeoutMs']-1,
              'runtime timeout')


def registration(index, area, job, view, record, revision):
    if not record['saved']:
        check(not view['artifacts'] and not view['evidence'] and 'patch:'+job not in index, 'extra artifact')
        return None, ''
    path = area / 'artifacts' / ('agent-' + job + '.patch')
    row = index.pop('patch:' + job)
    check(row['kind'] == 'patch' and row['path'] == str(path) and row['revision'] == revision and
          row['task_id'] is None and row['session_id'] is None, 'registration')
    meta = json.loads(row['metadata_json'])
    check(meta['agentId'] == job and meta['modifiedFiles'] + meta['untrackedFiles'] == record['labels'] and
          view['artifacts'] == record['labels'] + [str(path)] and view['evidence'] == ['artifact:patch:'+job],
          'view and registration')
    raw = safe_file(path).read_bytes().decode()
    check(fingerprint(raw) == dict(bytes=row['byte_length'], hash=row['hash']), 'registered bytes')
    return str(path), raw


def pop(calls, tool, args):
    name, given, text = calls.pop(0)
    check(name == tool and same(args, given), 'root action ' + tool)
    return text


def inspect(tmp, i):
    name, layout, arm = SCHEDULE[i]
    folder = tmp / ('case-' + str(i))
    project = folder / 'project'
    data = json.loads(safe_file(folder / 'result.json').read_bytes())
    check((data['id'], data['layout'], data['arm']) == (name, layout, arm), 'cell')
    parent = authorized_files(project, BASE, host=layout == 'legacy')
    check(parent == BASE and hashes(parent) == data['parent'] and
          git(project, 'rev-parse', 'HEAD').strip() == data['revision'] and
          not git(project, 'diff', '--cached', '--name-only', 'HEAD'), 'parent tree')
    prefix = sha256(str(project).encode()).hexdigest()
    storage = 'project-' + prefix[:16]
    if layout == 'legacy':
        area = project / '.adaptive-pi'
        trace = lines(area / 'traces.jsonl')
        trees = area / 'worktrees'
    else:
        area = tmp / '.local/share/adaptive-pi/projects' / storage
        state = tmp / '.local/state/adaptive-pi'
        trace = lines(state / 'projects' / storage / 'runs' / folder.name / 'trace.jsonl')
        trees = state / 'worktrees' / storage
        check(not (project / '.adaptive-pi').exists(), 'daily state inside workspace')
    check(not (project / '.git/worktrees').exists() and not trees.is_symlink() and
          (not trees.exists() or not list(trees.iterdir())), 'cleanup')
    db = safe_file(area / 'memory.sqlite')
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro', uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        index = {r['id']: r for r in conn.execute('SELECT * FROM artifact_index WHERE project_id=?',
                                                ('project-'+prefix[:12],))}
    artifacts, seen, before, paths, raw = set(), set(), {}, {}, {}
    total = agents = 0
    for stage, protocol in data['roots'].items():
        key, calls = session(folder, stage, protocol, trace)
        check(key not in seen, 'root session reused')
        seen.add(key)
        total += 2*len(calls)+1
        if stage == 'main' and name == 'idle':
            check(pop(calls, 'read', {'path': 'rate.txt'}) == BASE['rate.txt'], 'idle read')
        elif stage in ('main', 'prior'):
            rec = data[stage]
            target = name if stage == 'main' else 'prior'
            before[stage] = json.loads(safe_file(folder / (stage+'-before.json')).read_bytes())
            check(before[stage] == hashes(expected(target)), 'pre-cleanup file witness')
            spec = dict(resourceId='env-k5/worker', objective='Prepare the files.', workspace='isolated',
                        tools=['write', 'edit'])
            if target == 'timeout':
                spec['limits'] = dict(timeoutMs=CONFIG['timeoutMs'])
            start = json.loads(pop(calls, 'spawn_agent', spec))
            job = start['agentId']
            cancelled = json.loads(pop(calls, 'cancel_agent', dict(agentId=job))) if target == 'cancel' else None
            [view] = json.loads(pop(calls, 'wait_agents', dict(agentIds=[job])))
            check(view == json.loads(pop(calls, 'inspect_agent', dict(agentId=job))) and
                  (cancelled is None or view == cancelled), 'terminal views')
            lifecycle(trace, key, start, view, spec, rec['protocol'])
            agents += 1
            check(same([rec[k] for k in ('status', 'unknown', 'incomplete', 'total')], [view['status'],
                       view.get('unknownUsageRequests'), bool(view.get('usageIncomplete')), view['usage']['totalTokens']]),
                  'receipt fields')
            paths[stage], raw[stage] = registration(index, area, job, view, rec, data['revision'])
            if paths[stage]:
                artifacts.add(Path(paths[stage]))
            if name == 'refs' and stage == 'main':
                inputs = {'E': view['evidence'][0], 'I': 'patch:'+job, 'P': paths['main']}
            if stage == 'prior':
                check(pop(calls, 'read', dict(path=paths[stage])) == raw[stage] == data['oldRead'][0], 'prior bytes')
        else:
            for page, text in enumerate(data['pages']):
                args = {'path': paths['main']}
                if page:
                    args['offset'] = 2001
                check(pop(calls, 'read', args) == text, 'read page')
            if name == 'refs':
                check(paths['prior'] != paths['main'] and pop(calls, 'read', dict(path=paths['prior'])) ==
                      raw['prior'] == data['oldAgain'][0], 'previous generation')
        for probe in (p for p in data['probes'] if p['stage'] == stage):
            spec = dict(resourceId='env-k5/reader', objective='Review the artifact.', workspace='readonly',
                        tools=['read'], context={'artifactRefs': [inputs[probe['kind']]]})
            start = json.loads(pop(calls, 'spawn_agent', spec))
            [view] = json.loads(pop(calls, 'wait_agents', dict(agentIds=[start['agentId']])))
            lifecycle(trace, key, start, view, spec, probe['protocol'])
            check(view['status'] == 'completed' and not view['artifacts'] and not view['evidence'] and
                  view['usage']['totalTokens'] == len(probe['protocol']['frames'])*16, 'reader lifecycle')
            agents += 1
        check(not calls, 'unaccounted action')
    folder_artifacts = area / 'artifacts'
    check(not folder_artifacts.is_symlink() and (set(folder_artifacts.iterdir()) if folder_artifacts.exists() else set())
          == artifacts and not index, 'artifact inventory')
    check(len(trace) == total + 2*agents and len({r['agentId'] for r in trace if r['type'] == 'agent'}) == agents,
          'trace inventory')
    return dict(data=data, before=before, raw=raw, traceRows=len(trace))
