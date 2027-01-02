"""Check real SDK sessions, parent workspaces, traces and registrations before cleanup.

Only the synthetic test projects are authorized. Persist no full sessions, paths, IDs or raw traces.
"""
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3

from i12_sandbox import check
from k4_replay import BASE, authorized_files, fingerprint, git, hashes


def safe_file(path):
    check(path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1, 'regular file')
    return path


def lines(path):
    return list(map(json.loads, safe_file(path).read_bytes().splitlines()))


def session(folder, label, frames, trace):
    [file] = (folder / label).glob('*.jsonl')
    header, *entries = lines(file)
    key = header['id']
    check(header['type'] == 'session' and Path(header['cwd']) == folder / 'project', 'session origin')
    messages = [e['message'] for e in entries if e['type'] == 'message']
    check([m['role'] for m in messages] == ['system', 'user'] + ['assistant', 'toolResult'] * (len(frames)-1)
          + ['assistant'], 'message chain')
    roots = [r for r in trace if r['taskId'] == key and r['type'] == 'root_inference']
    actions = [r for r in trace if r['taskId'] == key and r['type'] == 'action']
    check(len(roots) == len(frames) == len(actions)+1 and len({r['spanId'] for r in roots}) == len(roots), 'root trace')
    calls = []
    for j, (tool, root) in enumerate(zip(frames, roots, strict=True)):
        msg = messages[2*j+2]
        check(root['status'] == 'completed' and root['resourceId'] == 'env-k4/root' and
              root['metadata']['sessionId'] == key and root['usage']['totalTokens'] == 16 and
              msg['model'] == 'root' and msg['provider'] == 'env-k4' and msg['usage']['totalTokens'] == 16,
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
              meta['actorResourceId'] == 'env-k4/root' and meta['executed'] and not meta['controlChanged'] and
              action['status'] == ('failed' if result['isError'] else 'completed'), 'action control')
        [value] = result['content']
        check(value['type'] == 'text', 'tool block')
        calls.append((block['arguments'], None if result['isError'] else value['text']))
    return key, calls


def compact(value):
    return len(json.dumps(value, separators=(',', ':'), ensure_ascii=False).encode())


def index(project, view, receipt, revision):
    area = project / '.adaptive-pi'
    patch_dir = area / 'artifacts'
    check(not patch_dir.is_symlink(), 'artifact folder')
    db = safe_file(area / 'memory.sqlite')
    project_id = project.name + '-' + sha256(str(project).encode()).hexdigest()[:12]
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro', uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        rows = list(conn.execute('SELECT * FROM artifact_index WHERE project_id=?', (project_id,)))
    entry = receipt['index']
    if entry is None:
        check(not rows and not view['artifacts'] and not view['evidence'] and
              (not patch_dir.exists() or not list(patch_dir.iterdir())), 'unexpected no-op receipt')
        return None, ''
    [row] = rows
    job = view['agentId']
    check(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', job), 'work id')
    file = patch_dir / f'agent-{job}.patch'
    check(row['id'] == 'patch:'+job and row['kind'] == 'patch' and row['path'] == str(file) and
          row['revision'] == revision and row['task_id'] is None and row['session_id'] is None and
          list(patch_dir.iterdir()) == [file], 'registered artifact')
    meta = json.loads(row['metadata_json'])
    check(meta == dict(agentId=job, modifiedFiles=entry['modifiedFiles'], untrackedFiles=entry['untrackedFiles']),
          'artifact metadata')
    changed = meta['modifiedFiles'] + meta['untrackedFiles']
    paths = view['artifacts']
    check(view['evidence'] == ['artifact:patch:'+job] and paths == changed + [str(file)] and
          [p for p in paths if Path(p).is_absolute()] == [str(file)], 'registered address')
    raw = safe_file(file).read_bytes().decode()
    check(fingerprint(raw) == dict(hash=row['hash'], bytes=row['byte_length']) ==
          dict(hash=entry['hash'], bytes=entry['bytes']), 'artifact bytes')
    typed = dict(view, artifacts=[str(file)], worktreeChanges=changed)
    check(compact(typed) - compact(view) == entry['checks']['inspectDelta'] and
          compact([typed]) - compact([view]) == entry['checks']['waitDelta'], 'reply delta')
    return str(file), raw


def inspect(folder, case):
    project = folder / 'project'
    receipt, witness = [json.loads(safe_file(folder / f'{name}.json').read_bytes()) for name in ('receipt', 'witness')]
    area = project / '.adaptive-pi'
    actual = authorized_files(project, BASE, host=True)
    check(actual == BASE and hashes(actual) == receipt['after'], 'parent changed')
    check(not list((area / 'worktrees').iterdir()) and not (project / '.git/worktrees').exists(), 'child cleanup')
    revision = git(project, 'rev-parse', 'HEAD').strip()
    check(not git(project, 'diff', '--cached', '--name-only', revision), 'parent index')
    trace = lines(area / 'traces.jsonl')
    one, first = session(folder, 'first', receipt['start'], trace)
    two, later = session(folder, 'next', receipt['later'], trace)
    check(one != two and len(trace) == 2*(len(first)+len(later))+4, 'trace size')
    (spec, start), (wait, listing), (inspect_args, details), *reads = first
    start, view = json.loads(start), json.loads(details)
    job = start['agentId']
    check(spec == dict(resourceId='env-k4/worker', objective='Write the fixture.', workspace='isolated', tools=['write'])
          and wait == dict(agentIds=[job]) and inspect_args == dict(agentId=job) and json.loads(listing) == [view]
          and view['status'] == 'completed' and view['summary'] == 'complete', 'spawn / wait / inspect')
    begin, end = [row for row in trace if row['type'] == 'agent']
    check(begin['status'] == 'running' and end['status'] == 'completed' and begin['taskId'] == end['taskId'] == one
          and begin['metadata']['parentSessionId'] == one and end['metadata']['sessionId'] == view['sessionId']
          and end['metadata']['workspace'] == 'isolated' and end['metadata']['tools'] == ['write'] and
          not end['metadata']['allowNetwork'] and end['artifactRefs'] == view['artifacts'], 'child lifecycle')
    for field in ('agentId', 'resourceId', 'spanId', 'traceId'):
        check(begin[field] == end[field] == start[field] == view[field], 'child identity')
    claims = end['metadata']['requestClaims']
    check(claims == len(receipt['worker']) and end['usage'] == view['usage'] and
          view['usage']['totalTokens'] == 16*claims, 'child dispatches')
    path, raw = index(project, view, receipt, revision)
    check(later[:2] == [({'timeoutMs': 0}, '[]'), (dict(agentId=job), None)], 'fresh session lookup')
    parent = [({'path': p}, receipt['parent'][p]) for p in case['writes']]
    check(reads == parent + ([({'path': path}, receipt['early'])] if path else []) and
          later[2:] == ([({'path': path}, receipt['late'])] if path else []), 'session read bytes')
    return dict(receipt=receipt, witness=witness, native=raw, revision=revision, claims=claims,
                traceRows=len(trace), addressBytes=len(path.encode()) if path else 0)
