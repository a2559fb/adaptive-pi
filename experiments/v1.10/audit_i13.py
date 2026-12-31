"""Run local codec fixtures, or check the published accounting tables offline."""
import argparse
from collections import Counter
import gzip
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, SDK, check, digest, run
from i13_verify import PAIRS, WIRE, exact, reconstruct, state

REFERENCE = 'e494b41037f336e9f2da3476f866c6beb8c6a318'
PUBLIC = ROOT / 'experiments/data/v1.10/i13.json'
SIZE = 2 * len(PAIRS)
AI = 'node_modules/@earendil-works/pi-ai/dist/'


def bindings():
    locks = {}

    def lock(name, h):
        value = digest(ROOT / name)
        check(value.startswith(h), name)
        locks[name] = value

    lock('docs/v1.10-env-i13-plan.md', '39d2d3bc088095bb79902b4ac905853abe2c86e2dca5f44669a3b4e8f90502f4')
    for name, h in [('i12-controls', '20179a4f03fb016312627f709dfaab82a0121a4db610c00639ffae1b9a808c61'),
                    ('i12', 'dc7707f36aa3568929999b2304943a5bac73823e18ac71dc1c9dac7062bcaccb')]:
        prior = f'experiments/data/v1.10/{name}.json'
        lock(prior, h)
        for path, value in json.loads((ROOT / prior).read_bytes())['hashes'].items():
            check(digest(ROOT / path) == value, path)
    for path, h in {
        'src/telemetry/usage.ts': 'fba40b7d4e25eecd', 'src/runtime/task-envelope.ts': '68237e2fcdcd4fd4',
        SDK + '/dist/core/agent-session.js': 'a0468f1cd0ac56c2',
        SDK + '/dist/core/model-runtime.js': 'e1fda34a4e82e106',
        SDK + '/dist/core/extensions/runner.js': '814277a2f35bb22b',
        SDK + '/dist/core/virtual-models.js': '83f1a9caa7bcd4cb',
        AI + 'api/openai-completions.js': '528d9347477e0362', AI + 'api/lazy.js': '8b8cdd13fdc49ff6',
        AI + 'api/simple-options.js': '7e80e985f50d968d', AI + 'utils/provider-retry.js': '98477eb5e02c33d7',
        'node_modules/openai/package.json': 'b57c23bbc8294d71', 'node_modules/openai/client.mjs': '7cffd2a437dc1eda',
        'node_modules/openai/core/streaming.mjs': 'd67e6405767b3b46',
        'node_modules/openai/resources/chat/completions/completions.mjs': '54107e7ec4d6dd7e',
    }.items():
        lock(path, h)
    for name in ('audit_i13.py', 'i13_verify.py', 'i13-host.mjs', 'i13-local.mjs', 'i13-books.mjs'):
        locks['experiments/v1.10/' + name] = digest(HERE / name)
    return locks


def collect(tmp, private):
    for i in range(SIZE):
        base = tmp / f'case-{i}'
        [session] = (base / 'sessions').glob('*.jsonl')
        data = (tmp / 'checks' / f'{i}.json.gz').read_bytes()
        t = json.loads(gzip.decompress(data))
        check(t['source'].encode() == session.read_bytes(), 'session bytes')
        cwd = base / 'project'
        check((cwd / 'source.txt').read_bytes() == b'thistle', 'read stimulus')
        check((cwd / '.adaptive-pi/traces.jsonl').read_bytes() == t['trace'].encode(), 'project trace bytes')
        with (private / f'{i}.json.gz').open('xb') as output:
            output.write(data)
    packet, audit = reconstruct(private)
    summarize(packet)
    return packet, audit


def summarize(data):
    rows, profiles = data['rows'], data['profiles']
    check([(r['name'], r['selection']) for r in rows] == PAIRS and data['pairs_checked'] == 44, 'pairs')
    counts = Counter()
    scores = {arm: Counter() for arm in 'NSHDE'}
    for row in rows:
        frames = row['frames']
        wire = WIRE.get(row['name'], [[200]])
        check([f['wire'] for f in frames] == wire, 'wire schedule')
        check(row['auto'] == int(row['name'] in ('agent', 'both')), 'agent retry')
        counts['agentRetries'] += row['auto']
        counts['duplicates'] += row['duplicates']
        counts['dispatches'] += len(frames)
        counts['actions'] += int(row['action'] is not None)
        check(row['local'] == ([{'entry': 'V', 'stop': 'error'}] if row['name'] == 'noRoute' else []), 'local error')
        counts['replies'] += len(frames) + len(row['local'])
        for f in frames:
            check(f['headers'] == 1 and f['payload'] == int(bool(f['wire'])) and
                  f['responses'] == [status for status in f['wire'] if status is not None], 'observation counts')
            counts[state(f['stop'])] += 1
            counts['known' if f['total'] is not None else 'unknown'] += 1
            counts['headers'] += f['headers']
            counts['payloads'] += f['payload']
            counts['attempts'] += len(f['wire'])
            counts['responses'] += len(f['responses'])
            counts['providerRetries'] += max(0, len(f['wire'])-1)
        check(set(row['accounts']) == set(scores), 'account types')
        for arm, indices in row['accounts'].items():
            check(all(type(k) is int and 0 <= k < len(profiles) for k in indices), 'receipt index')
            items = [profiles[k] for k in indices]
            score = scores[arm]
            matched = sum(exact(f, p) for f, p in zip(frames, items))
            score['matches'] += matched
            score['correctProjects'] += int(matched == len(items) == len(frames) and (arm != 'N' or not row['duplicates']))
            score['extra'] += max(0, len(items) - len(frames))
            score['absent'] += max(0, len(frames) - len(items))
            score['interrupted'] += sum(p['missing'] is not None for p in items)
            score['known'] += sum(p['total'] is not None for p in items)
    return dict(counts=counts, scores=scores)


def verify(folder):
    data = json.loads(PUBLIC.read_bytes())
    check(data['reference'] == REFERENCE and data['hashes'] == bindings(), 'source binding')
    if folder:
        expected = {'audit.csv', 'result.json'} | {f'{i}.json.gz' for i in range(SIZE)}
        check({p.name for p in folder.iterdir()} == expected | {'SHA256SUMS'} and
              not any(p.is_symlink() for p in folder.iterdir()), 'private file set')
        for line in (folder / 'SHA256SUMS').read_text().splitlines():
            h, name = line.split('  ')
            check(name in expected and digest(folder / name) == h, 'retained digest')
            expected.remove(name)
        check(not expected and PUBLIC.read_bytes() == (folder / 'result.json').read_bytes(), 'retained result')
        rebuilt, audit = reconstruct(folder)
        check(all(data[k] == v for k, v in rebuilt.items()) and audit == (folder / 'audit.csv').read_bytes(),
              'private reconstruction')
    print(json.dumps(summarize(data)))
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
        sys.stdout.buffer.write(run('i13-host.mjs', REFERENCE, SIZE, collect, bindings, args.retain))
