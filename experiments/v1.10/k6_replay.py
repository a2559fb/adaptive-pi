"""A separate staged Git reference, verified before either application route is used."""
from functools import lru_cache
import json
from pathlib import Path
import tempfile

from i12_sandbox import HERE, check, digest
from k4_replay import authorized_files, fingerprint, git, hashes, write
from k5_replay import BASE, same, seed

FIXTURE = HERE / 'k6-cases.json'
check(digest(FIXTURE) == 'e8b2b89288e4362158f2fbdb725f35c86ef5e3c25bb83259dfae15e5e4f4874f', 'cases')
CFG = json.loads(FIXTURE.read_bytes())
check(same(CFG['base'], BASE), 'base')
PROJECTS = [(layout, indexed, arm) for layout in CFG['layouts'] for indexed in CFG['indexed'] for arm in CFG['variants']]
SCALES = CFG['scale']


def files(kind, n):
    if kind == 'work':
        check(type(n) is int and 0 <= n < 3, 'job number')
        return BASE | CFG['writes'][n]
    check(kind == 'scale' and n in SCALES, 'scale number')
    name, text = CFG['tracked']
    changes = {name: text}
    for j in range(n):
        path = CFG['names'][j] if j < 4 else f'extra/f{j}.txt'
        changes[path] = CFG['values'][j % 4]
    return BASE | changes


@lru_cache(maxsize=8)
def reference(kind, n):
    data = files(kind, n)
    tracked = sorted(k for k in BASE if data[k] != BASE[k])
    added = sorted(data.keys() - BASE.keys())
    with tempfile.TemporaryDirectory(prefix='k6-ref-') as folder:
        root = Path(folder).resolve() / 'stage'
        rev = seed(root)
        write(root, data)
        git(root, 'add', '--', *data)
        raw = ''.join(git(root, 'diff', '--cached', '--no-renames', rev, '--', *group)
                      for group in [tracked, added] if group)
        return dict(baseRevision=rev, modifiedFiles=tracked, untrackedFiles=added, patch=raw, hasChanges=True)


def apply(kind, n, raw):
    # Bind bytes to the frozen file set BEFORE passing to Git. No general patch input.
    ref = reference(kind, n)
    check(ref['patch'] == raw, 'unbound patch')
    with tempfile.TemporaryDirectory(prefix='k6-restore-') as folder:
        root = Path(folder).resolve() / 'replica'
        check(seed(root) == ref['baseRevision'], 'restore baseline')
        expected = files(kind, n)
        rc = git(root, 'apply', '--check', '-', data=raw.encode())
        check(authorized_files(root, expected) == BASE, 'dry run mutation')
        applied = git(root, 'apply', '-', data=raw.encode()) if rc == 0 else None
        actual = authorized_files(root, expected)
        return dict(check=rc, apply=applied, exact=actual == expected, files=hashes(actual))


def scale(n, evidence):
    ref = reference('scale', n)
    check(evidence['n'] == n and same(evidence['before'], hashes(files('scale', n))) and
          same(evidence['single'], ref) and same(evidence['many'], ref), 'scale paths or bytes')
    single, many = evidence['single'], evidence['many']
    g, t = evidence['G'], evidence['T']
    check(same(g, dict(git=3+n, peakFiles=0, peakBytes=0)), 'G observations')
    check(t['git'] == (6 if n else 3) and set(t) == set(g) and
          all(type(t[k]) is int and (t[k] > 0 if n else t[k] == 0) for k in ['peakFiles', 'peakBytes']),
          'T observations')
    denied = [['failure', 5], ['revoked', 5]] if n == 4 else []
    check(evidence['stable'] is True and same(evidence['rejected'], denied), 'cleanup or grant')
    check(set(evidence) == {'single', 'many', 'n', 'G', 'T', 'rejected', 'stable', 'before'}, 'scale keys')
    outcomes = [apply('scale', n, rec['patch']) for rec in (single, many)]
    row = dict(n=n, git=[g['git'], t['git']], scratch=[t['peakFiles'], t['peakBytes']],
               patch=fingerprint(ref['patch']), exact=[out['exact'] for out in outcomes], rejected=denied)
    return row, outcomes


def scale_observed(row):
    n = row['n']
    ref = reference('scale', n)
    return dict(n=n, before=hashes(files('scale', n)), single=ref, many=ref, stable=True,
                G=dict(git=row['git'][0], peakFiles=0, peakBytes=0),
                T=dict(git=row['git'][1], peakFiles=row['scratch'][0], peakBytes=row['scratch'][1]),
                rejected=row['rejected'])
