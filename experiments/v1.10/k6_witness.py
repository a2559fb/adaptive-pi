"""Check the temporary host before disposal. No paths, actual IDs or session records in the export."""
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3

from i12_sandbox import check, digest
from k4_replay import authorized_files, fingerprint, git, hashes
from k4_witness import lines, safe_file
from k5_score import escaped
from k5_witness import lifecycle, pop, registration, session
from k6_replay import BASE, CFG, PROJECTS, files, reference, same


def load(path):
    return json.loads(safe_file(path).read_bytes())


def binding(folder, area, j, source, item, registered, raw):
    permit = item['permit']
    file = folder / ('entry-' + str(j))
    path = safe_file(Path(item['P']))
    stat = path.stat()
    version = ':'.join(map(str, [stat.st_dev, stat.st_ino, stat.st_size, stat.st_ctime_ns, stat.st_mtime_ns]))
    record = load(file)
    art = record['artifact']
    check(same(record, dict(source=source, artifact=art, version=version)), 'file generation')
    check(same(permit, dict(file=file.name, checksum=digest(file), source=source,
                            path=str(path), bytes=file.stat().st_size)), 'issuer binding')
    ref = reference('work', j)
    meta = dict(agentId=source['agent'], modifiedFiles=ref['modifiedFiles'], untrackedFiles=ref['untrackedFiles'])
    check(path.parent == area / 'artifacts' and type(art['createdAt']) is int and
          same(art, dict(id=item['I'], kind='patch', path=str(path), hash=fingerprint(raw)['hash'],
                         byteLength=len(raw.encode()), createdAt=art['createdAt'], revision=source['revision'],
                         metadata=meta)), 'observed registration')
    if registered:
        check(registered['created_at'] == art['createdAt'] and same(meta, json.loads(registered['metadata_json'])),
              'passive index')
    control = len(json.dumps(permit, separators=(',', ':'), ensure_ascii=False).encode()) - len('null')
    return [file.stat().st_size, control]


def storage(tmp, folder, project, layout):
    key = 'project-' + sha256(str(project).encode()).hexdigest()[:16]
    if layout == 'legacy':
        area = project / '.adaptive-pi'
        trace = area / 'traces.jsonl'
        trees = area / 'worktrees'
    else:
        area = tmp / '.local/share/adaptive-pi/projects' / key
        state = tmp / '.local/state/adaptive-pi'
        trace = state / 'projects' / key / 'runs' / folder.name / 'trace.jsonl'
        trees = state / 'worktrees' / key
        check(not (project / '.adaptive-pi').exists(), 'daily layout')
    check(not (project / '.git/worktrees').exists() and not trees.is_symlink() and not list(trees.iterdir()), 'trees')
    db = safe_file(area / 'memory.sqlite')
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro', uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        index = {r['id']: r for r in conn.execute('SELECT * FROM artifact_index')}
    check(all(r['project_id'] == key[:-4] for r in index.values()), 'index project')
    return area, key[:-4], lines(trace), index


def inspect(tmp, i):
    layout, indexed, arm = PROJECTS[i]
    folder = tmp / ('a-' + str(i))
    project = folder / 'project'
    area, project_id, trace, index = storage(tmp, folder, project, layout)
    inputs = load(folder / 'approved.json')
    check(len(inputs) == 3 and len({x['P'] for x in inputs}) == 3, 'approved inputs')
    approved_jobs = load(folder / 'jobs.json')
    check(len(approved_jobs) == 3 and len(set(approved_jobs)) == 3, 'authorized job inventory')
    for item in inputs:
        check(set(item) == {'E', 'I', 'P', 'permit'} and item['E'] == 'artifact:' + item['I'], 'input fields')
    rev = git(project, 'rev-parse', 'HEAD').strip()
    check(rev == reference('work', 0)['baseRevision'] and not git(project, 'diff', '--cached', '--name-only', 'HEAD'),
          'parent revision')
    check(len(index) == 3*indexed and len(trace) == 98, 'index count and trace inventory')
    agents = [r['agentId'] for r in trace if r['type'] == 'agent']
    check(len(set(agents)) == 15 and len(agents) == 30, 'agent inventory')
    roots, before, disk, records, size, phases = set(), [], [], [], [], []
    for label in CFG['phases']:
        data = load(folder / (label + '.json'))
        check(same([data[k] for k in ('phase', 'layout', 'indexed', 'arm', 'revision')],
                   [label, layout, indexed, arm, rev]), 'host frame origin')
        key, calls = session(folder, label, data['root'], trace)
        check(key not in roots, 'reused root')
        roots.add(key)
        check(len(data['writers']) == (3 if label == 'same' else 0), 'writer sessions')
        for j, worker in enumerate(data['writers']):
            item = inputs[j]
            spec = dict(resourceId='env-k5/worker', objective='Prepare the files.', workspace='isolated',
                        tools=['write', 'edit'])
            start = json.loads(pop(calls, 'spawn_agent', spec))
            job = start['agentId']
            check(job == approved_jobs[j], 'independent grant')
            [view] = json.loads(pop(calls, 'wait_agents', dict(agentIds=[job])))
            check(same(view, json.loads(pop(calls, 'inspect_agent', dict(agentId=job)))) and
                  view['status'] == 'completed' and view['usage']['totalTokens'] == 48, 'writer view')
            lifecycle(trace, key, start, view, spec, worker['protocol'])
            check(view['evidence'] == [item['E']] and item['I'] == 'patch:' + job and
                  item['P'] == str(area / 'artifacts' / ('agent-' + job + '.patch')) and
                  view['artifacts'] == worker['labels'] + [item['P']], 'address lineage')
            raw = safe_file(Path(item['P'])).read_bytes().decode()
            registered = index.get(item['I'])
            if indexed:
                check(registration(index, area, job, view, worker, rev) == (item['P'], raw), 'index entry')
            if arm == 'B':
                source = dict(agent=job, trace=start['traceId'], span=start['spanId'], status='completed',
                              worker=view['resourceId'], root=key, project=project_id, revision=rev)
                size.append(binding(folder, area, j, source, item, registered, raw))
            else:
                check(item['permit'] is None, 'unexpected permit')
            witness = load(folder / ('writer-' + str(j)) / 'main-before.json')
            check(same(witness, hashes(files('work', j))), 'before cleanup')
            before.append(witness)
            disk.append(raw)
            records.append(worker)
        for probe, case in zip(data['probes'], CFG['probes'], strict=True):
            refs = [inputs[int(code[1])][code[0]] for code in case['refs']]
            context = {'artifactRefs': refs} if refs else {'files': [inputs[0]['E']]}
            spec = dict(resourceId='env-k5/reader', objective='Check the files.', workspace='readonly',
                        tools=['read'], context=context)
            start = json.loads(pop(calls, 'spawn_agent', spec))
            [view] = json.loads(pop(calls, 'wait_agents', dict(agentIds=[start['agentId']])))
            lifecycle(trace, key, start, view, spec, probe['protocol'])
            check(view['status'] == 'completed' and not view['artifacts'] and not view['evidence'] and
                  view['usage']['totalTokens'] == 16*len(probe['protocol']['frames']), 'reader view')
            # Use the actual translated forms to check wire size, including this run's prefix.
            check(probe['name'] == case['name'], 'probe name')
            rendered = []
            prefix = 0
            for code, form in zip(case['refs'] or ['E0'], probe['forms'], strict=True):
                item = inputs[int(code[1])]
                if form in ('P', 'X'):
                    prefix += escaped(str(area / 'artifacts') + '/')
                rendered.append('- ' + (item['I'] + ' (patch): ' + item['P'] if form == 'X' else
                                        item['E'] if form == 'F' else item[form]))
            check(probe['line'] == escaped('\n'.join(rendered)) and probe['pathPrefix'] == prefix, 'line bytes')
        check(not calls and same(data['parent'], hashes(BASE | {inputs[0]['E']: CFG['collision']})), 'parent snapshot')
        phases.append(dict(root=data['root'], probes=data['probes']))
    check(not index and set((area / 'artifacts').iterdir()) == {Path(x['P']) for x in inputs}, 'artifacts')
    check(len(list(folder.glob('entry-*'))) == (3 if arm == 'B' else 0), 'binding inventory')
    expected = BASE | {inputs[0]['E']: CFG['collision']}
    check(same(authorized_files(project, expected, host=layout == 'legacy'), expected), 'parent bytes')
    return dict(i=i, before=before, disk=disk, writers=records, phases=phases, sizes=size,
                prefix=escaped(str(area / 'artifacts') + '/'), traceRows=len(trace), registered=3*indexed)


def scale_files(tmp, n):
    folder = tmp / ('scale-' + str(n))
    project = folder / 'project'
    check(not list((folder / 'private').iterdir()) and not (project / '.git/worktrees').exists() and
          not list((project / '.adaptive-pi/worktrees').iterdir()), 'scale scratch')
    check(authorized_files(project, BASE, host=True) == BASE and not git(project, 'diff', '--cached', '--name-only', 'HEAD'),
          'parent after scale test')
    return load(folder / 'scale.json')
