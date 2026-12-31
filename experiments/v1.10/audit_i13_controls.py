"""Retrospective checks on native Pi files, including a copied prefix without a new dispatch."""
import argparse
from collections import Counter
import csv
import gzip
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import audit_i13 as main
from i12_sandbox import HERE, ROOT, SDK, check, digest, run
from i13_verify import CODE, LABEL, PAIRS, fields, reconstruct, state

PUBLIC = ROOT / 'experiments/data/v1.10/i13-controls.json'


def bindings():
    locks = {
        'docs/v1.10-env-i13-controls.md': '21ec04956051578dce444098386f3bffe1c051851a324df1afbd0a112e9ad5ba',
        'experiments/data/v1.10/i13.json': 'eecd72131a50a4e647d966d9aa71a4e2a8336cf3fb9194c2f72e510d540fe3d4',
        SDK + '/dist/core/session-manager.js': 'df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8',
        SDK + '/dist/core/usage-totals.js': 'bf4f1a74e72ee1b615f9ebb3bc68898de7b622d996136c852266bd13d29f0058',
    }
    for name, h in locks.items():
        check(digest(ROOT / name) == h, name)
    check(main.bindings() == json.loads(main.PUBLIC.read_bytes())['hashes'], 'main inputs')
    for name in ('audit_i13_controls.py', 'i13-retro.mjs'):
        locks['experiments/v1.10/' + name] = digest(HERE / name)
    return locks


def observe(tmp, dirs):
    env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin')
    args = ['node', '--no-warnings', '--permission',
            *[f'--allow-fs-read={p}' for p in [ROOT/'node_modules', ROOT/'package.json', HERE/'i13-retro.mjs', *dirs]],
            *[f'--allow-fs-write={d}' for d in dirs], str(HERE / 'i13-retro.mjs')]
    lines = subprocess.check_output(args, cwd=tmp, env=env, timeout=60).splitlines()
    check(len(lines) == main.SIZE, 'replay count')
    return list(map(json.loads, lines))


def messages(entries):
    return [r for r in entries if r['type'] == 'message' and r['message']['role'] == 'assistant']


def witness(r):
    return dict(id=r['id'], **{k: v for k, v in r['message'].items() if k in
                               ('role', 'content', 'provider', 'model', 'stopReason', 'responseId', 'usage')})


def describe(r):
    m = r['message']
    vector = fields(m['usage'], ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'])
    check(vector in (LABEL, [0]*5), 'usage components')
    return (CODE[m['provider']+'/'+m['model']], state(m['stopReason']), vector[-1] or None)


def view(report, entries, moved=False):
    all_rows = messages(entries)
    # These files have only one original chain. The only context edits are
    # removals of failed attempts, independently checked by the main audit.
    hidden = {e['targetId'] for e in entries if e['type'] == 'context_edit' and e['replacement'] is None}
    raw = [e for e in all_rows if e['message']['api'] != 'pi-virtual']
    visible = raw[:1] if moved else [e for e in raw if e['id'] not in hidden]
    arms = dict(F=all_rows, K=raw, P=visible, S=[e for e in raw if describe(e)[1] == 'completed'])
    for k, v in arms.items():
        check(report[k] == list(map(witness, v)), 'file or projected assistant positions ' + k)
    known = [e for e in all_rows if describe(e)[-1] is not None]
    check(report['assistantMessages'] == len(all_rows) and fields(report['tokens'],
          ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) == [len(known)*x for x in LABEL], 'Pi totals')
    groups = Counter(describe(e)[0] for e in known)
    breakdown = {CODE[g['key']]: g['tokens'] for g in report['groups']}
    check(len(breakdown) == len(report['groups']) and breakdown == {k: n*16 for k, n in groups.items()}, 'cost breakdown')
    return dict(assistants=len(all_rows), total=report['tokens']['total'], by=breakdown), arms


def verify_one(t, i):
    name, selection = PAIRS[i//2]
    head, *entries = map(json.loads, t['source'].splitlines())
    report = t['retro']
    stats, arms = view(report['original'], entries)
    # Truth is keyed by persisted turn id and actual adapter entry, not by
    # whether a message looks physical or has a positive usage vector.
    turn_ids, pending = [], None
    for event in t['events']:
        if event['type'] == 'adapter':
            check(not pending, 'serial dispatch')
            pending = CODE[event['provider']+'/'+event['model']]
        if event['type'] == 'turn' and pending:
            turn_ids.append((event['entry'], pending))
            pending = None
    rows = arms['F']
    ids = [r['id'] for r in rows]
    truth = [ids.index(k) for k, code in turn_ids]
    check(not pending and all(describe(rows[ids.index(k)])[0] == code for k, code in turn_ids), 'truth')
    slots = {arm: [ids.index(r['id']) for r in chosen] for arm, chosen in arms.items()}
    result = dict(name=name, selection=selection, stats=stats, truth=truth, slots=slots)
    if name == 'again':
        a, b = report['original']['F']
        result['same'] = {**a, 'id': None} == {**b, 'id': None}
    if len(truth) == 2:
        moved, at = view(report['moved'], entries, True)
        new_head, *copy = map(json.loads, t['branch'].splitlines())
        prefix = entries[:entries.index(rows[0])+1]
        check(new_head['parentSession'] == t['originalPath'] and new_head['id'] != head['id'] and
              new_head['cwd'] == head['cwd'] and copy == prefix, 'exact copied chain')
        copied, extracted = view(report['copied'], copy)
        check(moved == stats and at['P'] == extracted['P'] == rows[:1], 'branch vs file')
        result['branch'] = dict(moved=moved['assistants'], visible=len(at['P']), copied=copied)
    else:
        check(set(report) == {'original'} and 'branch' not in t, 'unexpected copy')
    return result


def rebuild(folder):
    original, _ = reconstruct(folder)
    expected = json.loads(main.PUBLIC.read_bytes())
    check(all(expected[k] == v for k, v in original.items()), 'main packet replay')
    out = StringIO()
    write = csv.writer(out, lineterminator='\n').writerow
    write('pair name selection arm file_position issued chosen physical_state total'.split())
    rows = []
    for j in range(len(PAIRS)):
        pair = []
        for i in (2*j, 2*j+1):
            t = json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes()))
            pair.append(verify_one(t, i))
        check(pair[0] == pair[1], 'N/W retrospective disagreement')
        r = pair[0]
        rows.append(r)
        for arm, positions in r['slots'].items():
            for pos, e in enumerate(messages(list(map(json.loads, t['source'].splitlines()))[1:])):
                _, status, total = describe(e)
                write([j, r['name'], r['selection'], arm, pos, pos in r['truth'], pos in positions, status, total])
    return dict(study='ENV-I13-controls', rows=rows), out.getvalue().encode()


def collect(tmp, private):
    source = tmp / 'primary'
    source.mkdir()
    packet, _ = main.collect(tmp, source)
    expected = json.loads(main.PUBLIC.read_bytes())
    check(all(expected[k] == v for k, v in packet.items()), 'primary observation mismatch')
    dirs = [tmp / f'case-{i}' / 'sessions' for i in range(main.SIZE)]
    files = [next(d.glob('*.jsonl')) for d in dirs]
    observations = observe(tmp, dirs)
    for i, (folder, path, report) in enumerate(zip(dirs, files, observations, strict=True)):
        t = json.loads(gzip.decompress((source / f'{i}.json.gz').read_bytes()))
        check(path.read_bytes() == t['source'].encode(), 'parent changed')
        check(all(p.is_file() and not p.is_symlink() for p in folder.iterdir()), 'unexpected session artifact')
        extra = set(folder.iterdir()) - {path}
        if extra:
            [branch] = extra
            check(branch.suffix == '.jsonl', 'branch path')
            t.update(branch=branch.read_text(), originalPath=str(path))
        t.update(retro=report)
        with (private / f'{i}.json.gz').open('xb') as output:
            output.write(gzip.compress(json.dumps(t).encode(), mtime=0))
    return rebuild(private)


def verify(folder):
    packet = json.loads(PUBLIC.read_bytes())
    check(packet['hashes'] == bindings() and packet['reference'] == main.REFERENCE, 'bindings')
    if folder:
        names = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(main.SIZE)}
        check({p.name for p in folder.iterdir()} == names | {'SHA256SUMS'} and
              not any(p.is_symlink() for p in folder.iterdir()), 'batch file set')
        for line in (folder/'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in names and digest(folder/name) == h, 'digest')
            names.remove(name)
        actual, ledger = rebuild(folder)
        check(not names and PUBLIC.read_bytes() == (folder/'result.json').read_bytes() and
              actual['rows'] == packet['rows'] and ledger == (folder/'audit.csv').read_bytes(), 'reconstruction')
    rows = packet['rows']
    check([(r['name'], r['selection']) for r in rows] == PAIRS, 'pairs')
    for k in 'FKPS':
        count = Counter()
        for r in rows:
            truth, found = r['truth'], r['slots'][k]
            count['correctProjects'] += int(found == truth)
            count['missing'] += len(set(truth)-set(found))
            count['extra'] += len(set(found)-set(truth))
        print(k, dict(count))
    for group in [[r['stats'] for r in rows], [r['branch']['copied'] for r in rows if 'branch' in r]]:
        print(len(group), 'files,', sum(g['assistants'] for g in group), 'assistants,', sum(g['total'] for g in group), 'labels')
    print('private evidence checked' if folder else 'public rows only')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    option = parser.add_mutually_exclusive_group()
    option.add_argument('--retain', type=Path)
    option.add_argument('--saved', type=Path)
    option.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if args.verify or args.saved:
        verify(args.saved)
    else:
        sys.stdout.buffer.write(run('i13-host.mjs', main.REFERENCE, main.SIZE, collect, bindings, args.retain))
