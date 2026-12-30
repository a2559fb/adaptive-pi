"""Run an isolated first turn and independently check it before cleanup."""
import argparse
from collections import Counter
import csv
import gzip
from hashlib import sha256
from io import StringIO
from itertools import product
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REFERENCE = 'edb864344f725a871e55a2b76da6156bc9e2d89a'
PRIOR = 'experiments/data/v1.10/i11.json'
CASES = list(product('DSMCR', ['user', 'memory'], [True, False]))
SDK = 'node_modules/@earendil-works/pi-coding-agent'
PUBLIC = ROOT / 'experiments/data/v1.10/i11-controls.json'
USER, MEMORY, MARK = 'reedstone', 'dunelight', 'iriscanyon'


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def bindings():
    hashes = {'docs/v1.10-env-i11-controls.md': '1467a386428cd1eb4840d6c616d070faa75a4bd65595cfa42b2daf44ff4cf425',
              PRIOR: '3976cac15ad7f09ed2fd79717e0247d0c58a4e6b42a4f5bae90211200fe4efe6',
              SDK + '/dist/core/agent-session.js': 'a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f',
              SDK + '/dist/core/extensions/runner.js': '814277a2f35bb22bb950a5b73a61958936f790a2d6c2ad51cf94b6f73252649b'}
    for group in [hashes, *(json.loads((ROOT / f'experiments/data/v1.10/i{n}.json').read_bytes())['hashes'] for n in (11, 10))]:
        for name, h in group.items():
            check(digest(ROOT / name) == h, name)
    for path in (Path(__file__).resolve(), HERE / 'i11-delivery.mjs'):
        hashes[str(path.relative_to(ROOT))] = digest(path)
    check(json.loads((ROOT / SDK / 'package.json').read_bytes())['version'] == '1.10.0', 'SDK version')
    return hashes


def collect(root, index):
    base = root / f'case-{index}'
    [path] = (base / 'sessions').glob('*.jsonl')
    data = json.loads(gzip.decompress((root / 'checks' / f'{index}.json.gz').read_bytes()))
    check(path.read_bytes() == data['source'].encode(), 'file vs session')
    db = sqlite3.connect((base / 'project/.adaptive-pi/memory.sqlite').as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        [record] = db.execute("SELECT * FROM memory_records WHERE kind='semantic'").fetchall()
        data['record'] = dict(record)
        [hit] = db.execute("SELECT record_id FROM memory_records_fts WHERE memory_records_fts MATCH 'orchidpier' AND kind='semantic'").fetchall()
        check(hit[0] == record['id'], 'indexed source')
    finally:
        db.close()
    return data


def text(m):
    c = m['content']
    return c if isinstance(c, str) else '\n'.join(b['text'] for b in c if b['type'] == 'text')


def verify_trace(t, mode, pos, authorized):
    header, *events = map(json.loads, t['source'].splitlines())
    binding = t['binding']
    check(header['id'] == binding['scope']['session'] and t['order'] == ['route', 'context', 'inspect'], 'session or order')
    stored = t['record']
    check(stored['content'] == 'orchidpier ' + MEMORY + (' ' + MARK if pos == 'memory' else ''), 'memory source')
    check(set(json.loads(stored['allowed_providers'])) == ({'jev', 'delivery-fixture'} if authorized else {'unrelated'}), 'ACL')
    [original] = [e for e in events if e['type'] == 'message' and e['message']['role'] == 'user']
    check(text(original['message']) == t['input'] == 'orchidpier ' + USER + (' ' + MARK if pos == 'user' else ''), 'user source')
    check(binding['grants'] == [original['id']], 'separate classifier scope')
    custom = [e for e in events if e['type'] == 'custom_message']
    expected = authorized and mode in 'MCR'
    check(len(custom) == int(expected), 'attachment count')
    if custom:
        [last] = custom
        check(last['display'] is False and last['customType'] == 'adaptive-pi-memory-' +
              ('recall' if mode == 'M' else 'disclosure'), 'attachment type')
        check((MEMORY in text(last)) == (mode != 'C'), 'attachment body')
    messages = binding['messages']
    positions = [i for i, m in enumerate(messages) if m['role'] == 'user']
    expected_texts = [t['input']] + list(map(text, custom))
    check([text(messages[i]) for i in positions] == expected_texts, 'converted inputs')
    check([binding['origins'][i]['entry'] for i in positions] == [original['id']] + [e['id'] for e in custom], 'origin IDs')
    proposed = expected_texts[-1]
    check(binding['origins'][positions[-1]]['role'] == ('custom' if expected else 'user'), 'last origin')
    check(MEMORY not in t['system'] and MEMORY not in json.dumps([m for m in messages if m['role'] == 'system']), 'routing system')
    check([text(m) for m in t['boundary'] if m['role'] == 'user'] == expected_texts, 'ordinary boundary')
    check(any(MEMORY in text(m) for m in t['boundary'] if m['role'] == 'system') == (authorized and mode == 'S'), 'system delivery')
    check([m['role'] for m in t['context']] == ['user'] + (['custom'] if expected else []), 'context')
    check(t['F']['calls'] == t['Q']['calls'] and t['F']['decision'] == t['Q']['decision'], 'lazy equality')
    [args] = t['F']['calls']
    check(args['state'] == {'prompt': proposed}, 'classifier proposal')
    gate = t['G']
    if expected:
        check(gate['blocked'] and not gate['calls'] and 'text' not in gate['log'], 'gate must stop')
    else:
        check(gate['calls'] == t['F']['calls'] and gate['decision'] == t['F']['decision'], 'allowed input')
    decision = t['F']['decision']
    choice = 'S' if MARK in proposed else 'T'
    model = 'gpt-5.6-sol' if choice == 'S' else 'gpt-5.6-terra'
    check(decision['model']['id'] == model and decision['thinkingLevel'] == 'high', 'planned choice')
    [update] = [e for e in events if e['type'] == 'custom' and e['customType'] == 'pi.virtual-model-state']
    check(update['data']['state'] == decision['state'] == {'phase': 'planning', 'model': model}, 'phase')
    [reply] = [e['message'] for e in events if e['type'] == 'message' and e['message']['role'] == 'assistant']
    check(reply['provider'] == 'delivery-fixture' and reply['model'] == t['target'] == choice and text(reply) == 'acknowledged', 'local boundary')


def verify(rows, folder=None, live=False):
    check(len(rows) == len(CASES), 'design')
    ledger = StringIO(newline='')
    w = csv.writer(ledger)
    w.writerow(['case', *rows[0].keys()])
    for i, (row, (mode, pos, authorized)) in enumerate(zip(rows, CASES)):
        attached = authorized and mode in 'MCR'
        recalled = authorized and mode in 'MR'
        user_choice = 'S' if pos == 'user' else 'T'
        chosen = ('S' if recalled and pos == 'memory' else 'T') if attached else user_choice
        expected = dict(mode=mode, position=pos, authorized=authorized, origin='custom' if attached else 'user',
                        userPresent=True, memorySystem=False, memoryUser=recalled, memoryProposal=recalled, original=not attached,
                        boundarySystem=authorized and mode == 'S', boundaryUser=recalled, chosen=chosen,
                        changed=chosen != user_choice, gated=attached, order=['route', 'context', 'inspect'])
        check(row == expected, f'condition {i}')
        if folder:
            path = folder / f'{i}.json.gz'
            trace = collect(folder.parent, i) if live else json.loads(gzip.decompress(path.read_bytes()))
            verify_trace(trace, mode, pos, authorized)
            if live:
                with path.open('xb') as out:
                    out.write(gzip.compress(json.dumps(trace).encode(), mtime=0))
        w.writerow([i, *row.values()])
    if folder:
        if live:
            with (folder / 'audit.csv').open('xb') as out:
                out.write(ledger.getvalue().encode())
        else:
            check((folder / 'audit.csv').read_bytes() == ledger.getvalue().encode(), 'ledger')


def retain(folder, dest, result):
    files = ['audit.csv'] + [f'{i}.json.gz' for i in range(20)]
    for name in files:
        data = (folder / name).read_bytes()
        text = gzip.decompress(data) if name.endswith('.gz') else data
        check(not re.search(rb'fixture-only|apiKey|Bearer\s+|/home/|/Users/', text, re.I), 'private paths or credentials')
    dest.mkdir(mode=0o700)
    for name in files:
        shutil.copyfile(folder / name, dest / name)
        check(digest(folder / name) == digest(dest / name), 'retained file')
    (dest / 'result.json').write_bytes(result)
    (dest / 'SHA256SUMS').write_text(''.join(f'{digest(dest / name)}  {name}\n' for name in [*files, 'result.json']))


def run(dest):
    if dest:
        check(dest.is_absolute() and dest.parent.resolve(strict=True) == dest.parent and not dest.is_symlink() and not dest.exists(), 'require new private batch')
        check(not any(p == ROOT or (p / '.git').exists() or (p / '.git').is_symlink() for p in dest.parents), 'no retention in Git')
    locks = bindings()
    with tempfile.TemporaryDirectory(prefix='i11-delivery-') as folder:
        tmp = Path(folder).resolve()
        package = tmp / 'local-package'
        package.symlink_to(ROOT / SDK, target_is_directory=True)
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', PI_PACKAGE_DIR=str(package),
                   LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin', GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
        subprocess.run(['git', 'diff', '--quiet', REFERENCE, '--', 'src', 'package.json', 'package-lock.json'], cwd=ROOT, env=env, check=True)
        check(not subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard', '--', 'src'], cwd=ROOT, env=env), 'unexpected sources')
        reads = [tmp, HERE, ROOT / 'src', ROOT / 'package.json', ROOT / 'node_modules', '/usr/bin', '/bin', '/dev/null']
        for parent in [tmp, *tmp.parents]:
            for name in ('AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'):
                path = parent / name
                check(not path.exists() and not path.is_symlink(), 'choose a clean TMPDIR')
                reads.append(path)
        args = ['node', '--no-warnings', '--permission', '--allow-child-process', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE / 'i11-delivery.mjs')]
        rows = json.loads(subprocess.check_output(args, cwd=tmp, env=env, timeout=90))
        private = tmp / 'verified'
        private.mkdir()
        verify(rows, private, True)
        check(locks == bindings(), 'changed source')
        packet = dict(study='ENV-I11-controls', reference=REFERENCE, hashes=locks, model_requests=0, provider_calls=0,
                      production_change=False, natural_tasks=0, verified_files=True, rows=rows)
        result = (json.dumps(packet, indent=2) + '\n').encode()
        if dest:
            retain(private, dest, result)
        sys.stdout.buffer.write(result)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    option = parser.add_mutually_exclusive_group()
    option.add_argument('--retain', type=Path)
    option.add_argument('--saved', type=Path)
    option.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if not (args.verify or args.saved):
        run(args.retain)
        return
    packet = json.loads(PUBLIC.read_bytes())
    check(bindings() == packet['hashes'], 'bindings')
    if args.saved:
        files = {'result.json', 'audit.csv'} | {f'{i}.json.gz' for i in range(20)}
        for line in (args.saved / 'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in files and not (args.saved / name).is_symlink() and digest(args.saved / name) == h, 'manifest')
            files.remove(name)
        check(not files and (args.saved / 'result.json').read_bytes() == PUBLIC.read_bytes(), 'public binding')
    verify(packet['rows'], args.saved)
    print('20 first turns:', dict(Counter(r['origin'] for r in packet['rows'])), 'private traces checked' if args.saved else 'public only')


if __name__ == '__main__':
    main()
