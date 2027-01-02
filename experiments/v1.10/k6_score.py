"""Separate identification of the delivered job, successful replay and the cost of bringing it along."""
from k4_replay import fingerprint, hashes
from k5_score import protocol
from k6_replay import CFG, PROJECTS, SCALES, apply, check, files, reference, same


def controls(record):
    no_load = ('missing inactive subject receiver epoch project session revision work wrongTarget unknown '
               'ambiguous recordGone').split()
    blocked = 'provider pathProvider recordChange twin newVersion batch beforeRead inRead changedResult'.split()
    expected = {**{k: [0, 0] for k in no_load}, **{k: [1, 0] for k in blocked}, 'replay': [1, 1]}
    check(same(record, dict(allowed=[True, False], equalRows=True, rejected=expected)), 'component controls')
    return record


def writer(j):
    ref = reference('work', j)
    return dict(status='completed', interrupted=False, fired=False, saved=True, incomplete=False,
                unknown=None, total=48, labels=ref['modifiedFiles'] + ref['untrackedFiles'],
                protocol=protocol('worker', ['write', 'write']), stats=dict(calls=1, rejected=0, git=4))


def root(phase):
    steps = ['spawn_agent', 'wait_agents', 'inspect_agent']*3 if phase == 0 else []
    return protocol('root', steps + ['spawn_agent', 'wait_agents']*len(CFG['probes']))


def probe(arm, case, forms, prefix, disk):
    """Build the expected trace for *observed* forms, not an assumption that an ID expanded."""
    codes = case['refs']
    reads = []
    widths = []
    path_count = 0
    for code, form in zip(codes or ['F3'], forms, strict=True):
        slot = int(code[1])
        check(form in {'F': ['F'], 'E': ['E', 'X'], 'I': ['I', 'X'], 'P': ['P']}[code[0]], 'unrelated form')
        # ID 42 bytes, E 51, agent-<uuid>.patch 48; exclude only the variable artifact directory.
        widths.append(2 + dict(F=51, E=51, I=42, P=48, X=100)[form])
        if form in ('P', 'X'):
            path_count += 1
            if case['name'] != 'skip':
                reads.append(dict(slot=slot, text=disk[slot]))
        elif form == 'F':
            reads.append(dict(slot=3, text=CFG['collision']))
    overhead = prefix*path_count
    length = overhead + sum(widths) + 2*(len(widths)-1)
    count = len(codes) if arm == 'B' else 0
    n = len(reads)
    # For each bound item: lookup, each frame, pre-read, and each return (including earlier batch members).
    stats = dict(lookups=len(codes), loads=count, proof=count*(2 + 3*n), bodies=n if count else 0)
    return dict(name=case['name'], stats=stats, forms=list(forms), reads=reads, line=length, pathPrefix=overhead,
                protocol=protocol('reader', ['read']*n, [r['text'] for r in reads]))


def observe(i, forms, prefix):
    _, indexed, arm = PROJECTS[i]
    disk = [reference('work', j)['patch'] for j in range(3)]
    phases = [dict(root=root(phase), probes=[probe(arm, case, fs, prefix, disk)
               for case, fs in zip(CFG['probes'], phase_forms, strict=True)])
              for phase, phase_forms in enumerate(forms)]
    return dict(i=i, disk=disk, before=[hashes(files('work', j)) for j in range(3)],
                writers=[writer(j) for j in range(3)], phases=phases, prefix=prefix, traceRows=98, registered=3*indexed)


def score(i, evidence=None, forms=None):
    layout, indexed, arm = PROJECTS[i]
    if evidence is not None:
        prefix = evidence['prefix']
        check(type(prefix) is int and prefix > 0, 'local prefix')
        sizes = evidence['sizes']
        check(len(sizes) == (3 if arm == 'B' else 0) and
              all(len(pair) == 2 and all(type(b) is int and b > 0 for b in pair) for pair in sizes), 'binding sizes')
        forms = [[''.join(p['forms']) for p in stage['probes']] for stage in evidence['phases']]
        check(same(evidence, dict(sizes=sizes, **observe(i, forms, prefix))), 'witness or protocol')
    else:
        # Public arithmetic omits the local absolute prefix and any host-specific ticket widths.
        evidence = observe(i, forms, 0)
    check(len(forms) == 2, 'both processes')
    disk = evidence['disk']
    check(disk[0] == disk[2] and disk[0] != disk[1], 'same bytes control')
    outcomes = dict(disk=[apply('work', j, raw) for j, raw in enumerate(disk)], readers=[])
    stages = []
    for s, phase in enumerate(evidence['phases']):
        stage = dict(forms=forms[s], delivered=[], readCounts=[], lines=[], wire=[], proof=[], loads=[])
        for case, p in zip(CFG['probes'], phase['probes'], strict=True):
            reads = p['reads']
            targets = [int(code[1]) for code in case['refs']]
            actual = [r['slot'] for r in reads]
            if case['name'] == 'file':
                check(reads == [dict(slot=3, text=CFG['collision'])] and p['stats']['lookups'] == 0, 'ordinary path')
            elif case['name'] == 'skip':
                check(not reads and p['stats']['bodies'] == 0, 'skip read')
            else:
                restored = [apply('work', read['slot'], read['text']) for read in reads]
                outcomes['readers'].extend(restored)
                stage['delivered'].append(actual == targets and all(r['exact'] for r in restored) and
                                          all(outcomes['disk'][slot]['exact'] for slot in targets))
            stage['readCounts'].append(len(actual))
            stage['lines'].append((p['line'] - p['pathPrefix'])*len(p['protocol']['frames']))
            stage['wire'].append(sum(p['protocol']['wire']))
            stage['proof'].append(p['stats']['proof'])
            stage['loads'].append(p['stats']['loads'])
        stages.append(stage)
    row = dict(i=i, layout=layout, indexed=indexed, arm=arm, registered=evidence['registered'],
               exact=[r['exact'] for r in outcomes['disk']], stages=stages)
    return row, outcomes


def totals(group, s):
    check(len(group) == 4, 'cohort')
    stages = [r['stages'][s] for r in group]

    def add(key):
        return sum(sum(t[key]) for t in stages)

    return dict(delivered=add('delivered'), perType=[sum(t['delivered'][i] for t in stages) for i in range(4)],
                objects=add('readCounts')-4, reads=add('readCounts'), receiverFrames=24+add('readCounts'),
                lines=add('lines'), wire=add('wire'), loads=add('loads'), proof=add('proof'))


def summary(rows, scales):
    check([(r['layout'], r['indexed'], r['arm']) for r in rows] == PROJECTS, 'projects')
    check([r['n'] for r in scales] == SCALES, 'scales')
    stages = {name: {a: totals([r for r in rows if r['arm'] == a], s) for a in CFG['variants']}
              for s, name in enumerate(CFG['phases'])}
    check(all(r['exact'] == [True]*3 for r in rows), 'producer loss')
    path = all(r['stages'][s]['delivered'][2] for r in rows for s in range(2))
    reads = sum(group['reads'] for phase in stages.values() for group in phase.values())
    success = path and all(phase['B']['delivered'] == 16 for phase in stages.values())
    fewer = all(r['git'][1]*2 <= r['git'][0] for r in scales if r['n'] in (16, 64))
    batch = fewer and all(all(r['exact']) for r in scales)
    return dict(stages=stages, roots=24, writers=36, readers=144, rootFrames=12*(22+13), workerFrames=36*3,
                readerFrames=144+reads, transports=12*35+108+144+reads, actions=12*33+72+reads,
                directPath=path, diskChecks=36, receiverChecks=reads-24,
                bound='EXERCISE_BINDINGS_ONLY' if success else 'HOLD',
                batch='CHECK_LARGER_BATCHES' if batch else 'DO_NOT_ADOPT')
