"""Per-cell protocol accounting. Only the offline host run observes declarations and receiver inputs."""
from collections import Counter
import json
from pathlib import Path
import tempfile

from i12_sandbox import check
from k4_replay import fingerprint, hashes
from k5_replay import (ACTIONS, BASE, CHANGED, EMPTY, NEGATIVE, SCHEDULE, STOP,
                       expected, reference, replay, same, split_pages)

# Observed SDK declaration fingerprints, checked against the first and every subsequent frame.
TOOLS = dict(root=dict(bytes=9643, hash='e747192d98e7cec3e5252958b55eb96b5f3f692c932ae96979d5c13286ce434c'),
             worker=dict(bytes=1612, hash='eb9d244c0a7cd8177787cc8b6de7ddb854039d84d206cdad7e40352bd31c1381'),
             reader=dict(bytes=686, hash='0b19458948dd0bd9d666f9e99953fa66132cd461c40d41170e871e5315a437ed'))


def escaped(text):
    return len(json.dumps(text, ensure_ascii=False).encode())-2


def protocol(actor, steps, reads=(), end='stop'):
    check(steps.count('read') == len(reads), 'read text count')
    wire = [0]
    it = iter(reads)
    for step in steps:
        wire.append(wire[-1] + (escaped(next(it)) if step == 'read' else 0))
    return dict(frames=steps+[end], wire=wire, tools=TOOLS[actor])


def worker(name, arm, tracked, added):
    stopped, rejected = name in STOP, name in NEGATIVE
    status = 'failed' if rejected else {'cancel': 'cancelled', 'timeout': 'timeout'}.get(name, 'completed')
    ops = [x[0] for x in ACTIONS[name]]
    commands = 2 if arm == 'N' else 2 + int(bool(tracked)) + len(added)
    if rejected:
        commands = 0 if name == 'revoke' else 3
    return dict(status=status, interrupted=stopped, fired=name == 'fault', saved=bool(tracked or added),
                stats=dict(calls=1+int(rejected), rejected=2*int(rejected), git=commands),
                protocol=protocol('worker', ops, end='hold' if stopped else 'stop'), labels=tracked+added,
                incomplete=stopped or rejected, unknown=1 if stopped else None, total=16*(len(ops)+int(not stopped)))


def probes(forms, patch):
    check(len(forms) == 6, 'six reference deliveries')
    out = []
    for i, form in enumerate(forms):
        kind = 'EIP'[i % 3]
        check(form in {'E': ['evidence'], 'I': ['expanded', 'id'], 'P': ['path']}[kind], 'input form')
        read = form in ('expanded', 'path')
        out.append(dict(stage='main' if i < 3 else 'fresh', kind=kind, form=form, read=patch if read else None,
                        protocol=protocol('reader', ['read']*read, [patch]*read)))
    return out


def observed(i, evidence, forms):
    """Recheck saved public observations or the actual finite private projection, never create a missing receipt."""
    name, layout, arm = SCHEDULE[i]
    raw, before, roots = {}, {}, {}
    if evidence is None:
        with tempfile.TemporaryDirectory(prefix='k5-public-') as folder:
            for stage, job in [('main', name), ('prior', 'prior')]:
                if job != 'idle' and (stage == 'main' or name == 'refs'):
                    raw[stage] = reference(Path(folder)/stage, job, 'N' if stage == 'prior' else arm)[1]
        pages = split_pages(raw.get('main', ''))
    else:
        raw = evidence['raw']
        pages = evidence['data']['pages']
        check(set(raw) == ({'main', 'prior'} if name == 'refs' else set() if name == 'idle' else {'main'}) and
              all(isinstance(text, str) for text in raw.values()) and isinstance(pages, list), 'disk projection')
    patch = raw.get('main', '')
    revision, tracked, added, results = replay(name, arm, patch, pages)
    data = dict(id=name, arm=arm, layout=layout, revision=revision, roots=roots, probes=[], pages=pages, parent=hashes(BASE))
    common = ['spawn_agent', 'wait_agents', 'inspect_agent']
    if name == 'refs':
        old = raw['prior']
        oldrev, prev, extra, outcomes = replay('prior', 'N', old, [old])
        check(oldrev == revision and old != patch and all(r['exact'] for r in outcomes.values()), 'earlier job')
        before['prior'] = hashes(expected('prior'))
        roots['prior'] = protocol('root', common+['read'], [old])
        data.update(prior=worker('prior', 'N', prev, extra), oldRead=[old], oldAgain=[old], oldChecks=2,
                    probes=probes(forms, patch))
    else:
        check(forms == [], 'extra receiver')
    if name != 'idle':
        before['main'] = hashes(expected(name))
        data['main'] = worker(name, arm, tracked, added)
    extra = ['spawn_agent', 'wait_agents']*3 if name == 'refs' else []
    if name == 'idle':
        roots['main'] = protocol('root', ['read'], [BASE['rate.txt']])
    else:
        roots['main'] = protocol('root', common[:1]+['cancel_agent']*(name == 'cancel')+common[1:]+extra)
    texts = pages + data.get('oldAgain', [])
    roots['fresh'] = protocol('root', ['read']*len(texts)+extra, texts)
    trace_rows = sum(2*len(v['frames'])-1 for v in roots.values()) + 2*(len(before)+len(data['probes']))
    if evidence is not None:
        check(same(evidence, dict(data=data, raw=raw, before=before, traceRows=trace_rows)), 'protocol / witness')
        data = evidence['data']
    return data, patch, results


def project(i, evidence=None, forms=None):
    if evidence is not None:
        forms = [p['form'] for p in evidence['data']['probes']]
    elif forms is None:
        forms = []
    data, patch, results = observed(i, evidence, forms)
    main, prior = data.get('main', {}), data.get('prior', {})
    stats = main.get('stats', {})
    name = data['id']
    groups = [list(data['roots'].values()), [r['protocol'] for r in (main, prior) if r],
              [p['protocol'] for p in data['probes']]]
    counts = [sum(len(p['frames']) for p in group) for group in groups]
    calls = sum(counts)-sum(map(len, groups))
    pages = data['pages']
    primary = sum(escaped(text)*(len(pages)-j) for j, text in enumerate(pages))
    exact_paths = {p for p, value in expected(name).items() if BASE.get(p) != value} if name in CHANGED else set()
    labels = main.get('labels', [])
    outcomes = {key: {k: v for k, v in r.items() if k != 'files'} for key, r in results.items()}
    row = dict(id=name, layout=data['layout'], arm=data['arm'], status=main.get('status'),
               frames=counts, toolCalls=calls, claims=len(main.get('protocol', {}).get('frames', [])),
               incomplete=main.get('incomplete'), unknown=main.get('unknown'), total=main.get('total'),
               captures=stats.get('calls', 0), rejected=stats.get('rejected', 0), git=stats.get('git', 0),
               labels=labels, files=len(exact_paths), literal=len(set(labels) & exact_paths),
               patch=fingerprint(patch) if patch else None, pages=[len(v.encode()) for v in pages],
               firstWire=primary, allWire=sum(sum(v['wire']) for group in groups for v in group),
               forms=forms, readerReads=sum(p['read'] is not None for p in data['probes']),
               oldChecks=data.get('oldChecks', 0), results=outcomes)
    return row, results


def totals(rows):
    changes = [r for r in rows if r['id'] in CHANGED]
    check(len(changes) == 16 and len(rows) == 22, 'paired cohort')
    return dict(applied=sum(r['results']['disk']['apply'] == 0 for r in changes),
                disk=sum(r['results']['disk']['exact'] for r in changes),
                read=sum(r['results']['read']['exact'] for r in changes),
                stoppedExact=sum(r['results']['disk']['exact'] for r in changes if r['id'] in STOP),
                acceptedIncomplete=[r['id'] for r in changes if r['layout'] == 'legacy' and
                                    r['results']['disk']['apply'] == 0 and not r['results']['disk']['exact']],
                patchBytes=sum(r['patch']['bytes'] for r in changes), pageBytes=sum(sum(r['pages']) for r in changes),
                pages=sum(len(r['pages']) for r in changes),
                frames=[sum(r['frames'][j] for r in rows) for j in range(3)],
                **{k: sum(r[k] for r in rows) for k in ['toolCalls', 'git', 'literal', 'files', 'firstWire', 'allWire']})


def summarize(rows):
    check([(r['id'], r['layout'], r['arm']) for r in rows] == SCHEDULE, 'schedule')
    paired = [r for r in rows if r['id'] not in NEGATIVE]
    controls = [r for r in rows if r['id'] in NEGATIVE]
    comparisons = {a: totals([r for r in paired if r['arm'] == a]) for a in 'NG'}
    fields = ('frames', 'claims', 'toolCalls', 'status', 'incomplete', 'unknown', 'total', 'forms')
    same_work = all(all(n[k] == g[k] for k in fields)
                    for n, g in zip(paired[::2], paired[1::2], strict=True))
    refs = [r for r in paired if r['id'] == 'refs']
    check(len(refs) == 4 and all(r['oldChecks'] == 2 for r in refs), 'old registrations')
    check(all(r['patch'] is None and r['labels'] == [] for r in rows if r['id'] in EMPTY | NEGATIVE), 'unexpected export')
    check(all(r['rejected'] == 2 and r['status'] == 'failed' for r in controls), 'negative capture')
    decision = 'FURTHER_COMPATIBILITY_ONLY' if same_work else 'HOLD'
    if min(comparisons['G'][k] for k in ('disk', 'read')) < 16:
        decision = 'STOP_AS_LOSSLESS_REPLACEMENT'
    return dict(decision=decision, paired=comparisons, sameDispatchAndStatus=same_work,
                cells=len(rows), roots=2*len(rows)+len(refs), isolated=sum(r['status'] is not None for r in rows)+len(refs),
                readonly=6*len(refs), transports=sum(sum(r['frames']) for r in rows),
                toolCalls=sum(r['toolCalls'] for r in rows), statuses=dict(sorted(Counter(r['status'] or 'idle' for r in rows).items())),
                unknownRequests=sum(r['unknown'] for r in rows if r['id'] in STOP),
                readerForms=[dict(sorted(Counter(r['forms'][j] for r in refs).items())) for j in range(6)],
                attempts=sum(r['captures'] for r in controls), rejected=sum(r['rejected'] for r in controls))
