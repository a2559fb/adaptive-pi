"""Build previous work once per fixture run. Restore from actual patch bytes, not the intended write."""
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, check, digest, run
from k4_replay import authorized_files, fingerprint, git, hashes, write
from k4_witness import safe_file
from k5_replay import BASE, seed

REF = '2d92ad36407865a76fad081693ca251e976c73ae'
CASES = HERE / 'k7-cases.json'
check(digest(CASES) == '0aed2330317e042b12eaceb678b9da0bb010ecbb9b519779e7ca4bf080da99fa', 'K7 cases')
FIX = json.loads(CASES.read_bytes())
SAVED = HERE / 'k7-saved.json'


def restore(folder, previous, patch):
    check(any(previous==item['previous'] for item in FIX['cases']), 'unauthorized previous work')
    name = previous['name']
    stage, dest = folder/'stage', folder/'restored'
    rev = seed(stage)
    write(stage, {name: previous['csv']})
    git(stage, 'add', '--', name)
    reference = git(stage, 'diff', '--cached', '--no-renames', rev, '--', name)
    check(reference == patch and rev == seed(dest), 'unbound input')
    check(git(dest, 'apply', '--check', '-', data=patch.encode()) == 0 and
          authorized_files(dest, BASE) == BASE, 'dry mutation')
    check(git(dest, 'apply', '-', data=patch.encode()) == 0, 'apply')
    target = BASE | {name: previous['csv']}
    actual = authorized_files(dest, target)
    check(actual == target, 'old work differs')
    return dict(revision=rev, before=hashes(target), stats={'git': 3}, **fingerprint(patch)), actual[name]


def collect(tmp, _private):
    values = []
    for i, case in enumerate(FIX['cases']):
        folder = tmp/f'job-{i}'
        repo, saves = folder/'project', folder/'outputs'
        check(not (repo/'.git/worktrees').exists() and not list((repo/'.adaptive-pi/worktrees').iterdir()) and
              authorized_files(repo, BASE, host=True) == BASE, 'worktree')
        old = case['previous']
        name = old['name'].replace('.csv', '.patch')
        check(list(saves.iterdir()) == [saves/name], 'one saved patch')
        text = safe_file(saves/name).read_bytes().decode('ascii')
        proof, restored = restore(folder, old, text)
        check(proof == json.loads(safe_file(folder/'witness.json').read_bytes()), 'witness')
        values.append(dict(name=name, patch=text, csv=restored, witness=proof))
    return dict(values=values), b''


def generate():
    raw = run('k7-produce.mjs', REF, 8, collect, lambda: {}, None)
    return (json.dumps(json.loads(raw)['values'], indent=2)+'\n').encode()


def verify():
    check(digest(SAVED)=='37eb17fde55f7a3ec328d312e475b2b0ece8c4988c1cac49ad9e6fc6a164d647', 'prior work snapshot')
    values = json.loads(SAVED.read_bytes())
    for case, record in zip(FIX['cases'], values, strict=True):
        with tempfile.TemporaryDirectory(prefix='check-old-') as d:
            proof, text = restore(Path(d).resolve(), case['previous'], record['patch'])
            check(proof == record['witness'] and text == record['csv'] and
                  record['name'] == case['previous']['name'].replace('.csv', '.patch'), 'prior identity')
    return values


if __name__ == '__main__':
    sys.stdout.buffer.write(generate())
