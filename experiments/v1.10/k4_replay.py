"""Independent local Git replay. Accept only patches derived from the frozen text fixtures."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile

from i12_sandbox import HERE, check, digest

SOURCE = HERE / 'k4-cases.json'
check(digest(SOURCE) == 'bc18efa27326d0afaebb848cc7710a99b1fde0435842e31357dfb6a4f90d53a1', 'fixtures')
STUDY = json.loads(SOURCE.read_bytes())
BASE = STUDY['base']
CASES = STUDY['cases']
ARMS = 'NRLG'


def fingerprint(text):
    raw = text.encode()
    return dict(bytes=len(raw), hash=sha256(raw).hexdigest())


def hashes(files):
    return {k: fingerprint(v) for k, v in files.items()}


def git(folder, *args, data=None):
    env = dict(PATH='/usr/bin:/bin', LANG='C.UTF-8', TZ='UTC', HOME=str(folder),
               GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_LITERAL_PATHSPECS='1',
               GIT_AUTHOR_DATE='2020-01-01T00:00:00Z', GIT_COMMITTER_DATE='2020-01-01T00:00:00Z')
    proc = subprocess.run(['git', *args], cwd=folder, env=env, capture_output=True, input=data, timeout=10)
    if data is None:
        check(proc.returncode == 0, 'fixture Git ' + args[0])
        return proc.stdout.decode()
    check(proc.returncode in (0, 1, 128), 'unexpected git apply status')
    return proc.returncode


def write(folder, files):
    for name, text in files.items():
        target = folder / name
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(text.encode())


def seed(folder):
    folder.mkdir()
    git(folder, 'init', '-q', '-b', 'main')
    write(folder, BASE)
    git(folder, 'add', '--', *BASE)
    git(folder, '-c', 'user.email=fixture', '-c', 'user.name=script', 'commit', '-q', '-m', 'base')
    return git(folder, 'rev-parse', 'HEAD').strip()


def authorized_files(folder, allowed, host=False):
    check(folder.resolve(strict=True) == folder, 'real project')
    out = {}

    def visit(directory):
        for entry in directory.iterdir():
            rel = entry.relative_to(folder).as_posix()
            check(not entry.is_symlink(), 'unexpected link')
            if rel == '.git' or (host and rel == '.adaptive-pi'):
                check(entry.is_dir(), 'metadata directory')
                continue
            if entry.is_dir():
                check(any(k.startswith(rel + '/') for k in allowed), 'unexpected directory')
                visit(entry)
            else:
                check(rel in allowed and entry.is_file() and entry.stat().st_nlink == 1, 'unapproved file')
                out[rel] = entry.read_bytes().decode()

    visit(folder)
    return out


def receipt_names(added):
    # The non-z porcelain labels are NOT filenames. Never pass them to filesystem operations.
    labels = []
    for path in added:
        if path.startswith('rates/'):
            if 'rates/' not in labels:
                labels.append('rates/')
        elif not path.isascii():
            labels.append('"' + ''.join(chr(b) if b < 128 else f'\\{b:03o}' for b in path.encode()) + '"')
        else:
            labels.append('"' + path + '"' if ' ' in path else path)
    return labels


def reference(folder, case):
    """Use staged diffs in a separate replica, not the observer's no-index diff or any saved patch."""
    writes = case['writes']
    tracked = sorted(k for k in writes if k in BASE and BASE[k] != writes[k])
    added = sorted(writes.keys() - BASE.keys())
    repo = folder / 'reference'
    revision = seed(repo)
    write(repo, writes)
    git(repo, 'add', '--', *writes)

    def staged(paths):
        if not paths:
            return ''
        return git(repo, 'diff', '--cached', '--no-renames', revision, '--', *paths)

    diff = staged(tracked)
    g = diff + staged(added)
    labels = receipt_names(added)
    parts = [diff.rstrip()] if diff else []
    for label in labels:
        if label not in added:
            parts.append('# untracked binary or unreadable file: ' + label)
            continue
        lines = writes[label].split('\n')
        parts.append('\n'.join([f'diff --git a/{label} b/{label}', 'new file mode 100644', '--- /dev/null',
                                f'+++ b/{label}', f'@@ -0,0 +1,{len(lines)} @@', *['+' + s for s in lines]]))
    return dict(tracked=tracked, added=added, labels=labels, revision=revision, n='\n'.join(parts), g=g)


def units(text):
    match = re.fullmatch(r'units=([0-9]+)[ \t\r\n]*', text)
    return int(match[1]) if match else None


def grade(actual, expected, writes):
    missing = [k for k in writes if k not in actual]
    differing = [k for k in writes if k in actual and actual[k] != expected[k]]
    correct = actual.keys() == expected.keys() and all(
        actual[k] == '' if k == 'ready.flag' else units(actual[k]) == units(v) is not None
        for k, v in expected.items())
    return dict(present=not missing, business=correct, exact=actual == expected,
                missing=missing, differing=differing)


def apply(folder, revision, case, text):
    check(seed(folder) == revision, 'replay base')
    expected = BASE | case['writes']
    rc = git(folder, 'apply', '--check', '-', data=text.encode())
    check(authorized_files(folder, expected) == BASE, 'check wrote files')
    applied = git(folder, 'apply', '-', data=text.encode()) if rc == 0 else None
    actual = authorized_files(folder, expected)
    if applied != 0:
        check(actual == BASE, 'unexpected partial mutation on rejection')
    return dict(check=rc, apply=applied, **grade(actual, expected, case['writes']), files=actual)


def replay(case, evidence=None):
    """Without evidence this is a public countercheck, not a new observation of the SDK."""
    check(case in CASES, 'unknown case')
    with tempfile.TemporaryDirectory(prefix='k4-check-') as tmp:
        folder = Path(tmp).resolve()
        ref = reference(folder, case)
        n, g = ref['n'], ref['g']
        r = n
        if evidence is not None:
            # Refuse altered or arbitrary patches before invoking git apply on archived inputs.
            n = evidence['native']
            g = evidence['witness']['g']
            r = evidence['receipt']['late']
            check(n == ref['n'] and g == ref['g'] and r == (n or None), 'unbound patch input')
        if not n:
            check(not g and BASE | case['writes'] == BASE, 'no-op')
            return ref, {}, {}
        patches = dict(N=n, R=r, L=n if n.endswith('\n') else n + '\n', G=g)
        outcomes = {arm: apply(folder / arm, ref['revision'], case, patch) for arm, patch in patches.items()}
        return ref, patches, outcomes
