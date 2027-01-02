"""Reconstruct authorized fixture effects and apply only byte-bound patches to fresh repositories."""
import json
from pathlib import Path
import re
import tempfile

from i12_sandbox import HERE, check, digest
from k4_replay import authorized_files, git, write

SOURCE = HERE / 'k5-cases.json'
check(digest(SOURCE) == '58b5ae2f99256d290e32c055dbb2430399b1732a9b41d591d19851686e655778', 'K5 cases')
CONFIG = json.loads(SOURCE.read_bytes())
BASE = CONFIG['base']
SCHEDULE = [(c['id'], layout, arm) for c in CONFIG['cases'] for layout in CONFIG['layouts']
            for arm in CONFIG['arms'] if arm == 'G' or c['id'] not in CONFIG['onlyG']]
ACTIONS = {c['id']: c['actions'] for c in CONFIG['cases']} | {'prior': CONFIG['prior']}
NEGATIVE = set(CONFIG['onlyG'])
EMPTY = {'idle', 'ignored', 'restore'}
CHANGED = set(ACTIONS) - EMPTY - NEGATIVE - {'prior'}
STOP = {'cancel', 'timeout'}


def same(a, b):
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def expected(name):
    files = BASE.copy()
    for tool, path, arg, *rest in ACTIONS[name]:
        if tool == 'edit':
            check(files[path].count(arg) == 1, 'edit target')
            files[path] = files[path].replace(arg, rest[0])
        else:
            check(tool == 'write', 'tool')
            files[path] = arg if isinstance(arg, str) else ''.join(
                f"{i}\t{i % arg['mod']}\n" for i in range(1, arg['rows']+1))
    return files


def seed(folder):
    folder.mkdir()
    git(folder, 'init', '-q', '-b', 'main')
    write(folder, BASE)
    git(folder, 'add', '--', *BASE)
    git(folder, '-c', 'user.email=fixture', '-c', 'user.name=script', 'commit', '-q', '-m', 'base')
    return git(folder, 'rev-parse', 'HEAD').strip()


def reference(folder, name, arm):
    """G crosscheck uses a separate index with staged changes, never the live capture helper."""
    revision = seed(folder)
    files = expected(name)
    if name in NEGATIVE | EMPTY:
        return revision, '', [], []
    tracked = sorted(k for k in BASE if BASE[k] != files[k])
    added = sorted(files.keys() - BASE.keys())
    write(folder, files)
    labels = [s[3:] for s in git(folder, 'status', '--porcelain').splitlines() if s.startswith('?? ')]
    git(folder, 'add', '--', *files)

    def staged(paths):
        return git(folder, 'diff', '--cached', '--no-renames', revision, '--', *paths) if paths else ''

    tracked_diff = staged(tracked)
    if arm == 'G':
        return revision, tracked_diff + staged(added), tracked, added
    parts = [tracked_diff.rstrip()] if tracked_diff else []
    for label in labels:
        if label not in added:
            parts.append('# untracked binary or unreadable file: ' + label)
        else:
            lines = files[label].split('\n')
            parts.append('\n'.join([f'diff --git a/{label} b/{label}', 'new file mode 100644', '--- /dev/null',
                                    f'+++ b/{label}', f'@@ -0,0 +1,{len(lines)} @@', *['+' + s for s in lines]]))
    return revision, '\n'.join(parts), tracked, labels


def join_pages(pages):
    check(len(pages) in (1, 2), 'read pages')
    if len(pages) == 1:
        return pages[0]
    # Pi returns whole lines separated by LF and a notice instead of the boundary separator.
    match = re.search(r'\n\n\[Showing lines 1-2000 of (\d+)\. Use offset=2001 to continue\.\]\Z', pages[0])
    check(match is not None, 'read notice')
    head = pages[0][:match.start()]
    result = head + '\n' + pages[1]
    check(head.count('\n') == 1999 and int(match[1]) == len(result.split('\n')), 'line count')
    return result


def split_pages(raw):
    if not raw:
        return []
    lines = raw.split('\n')
    # The notice uses totalFileLines (including an empty final segment), not truncation.totalLines.
    n = len(lines)
    if n - int(not lines[-1]) <= 2000:
        return [raw]
    suffix = f'\n\n[Showing lines 1-2000 of {n}. Use offset=2001 to continue.]'
    return ['\n'.join(lines[:2000]) + suffix, '\n'.join(lines[2000:])]


def restore(folder, revision, name, text):
    check(seed(folder) == revision, 'restore base')
    files = expected(name)
    rc = git(folder, 'apply', '--check', '-', data=text.encode())
    check(authorized_files(folder, files) == BASE, 'dry run mutation')
    apply = git(folder, 'apply', '-', data=text.encode()) if rc == 0 else None
    actual = authorized_files(folder, files)
    check(apply == 0 or actual == BASE, 'partial nonzero application')
    return dict(check=rc, apply=apply, exact=actual == files, absent=sorted(files.keys() - actual.keys()),
                different=sorted(k for k in actual if files[k] != actual[k]), files=actual)


def replay(name, arm, disk=None, pages=None):
    check(name in ACTIONS and arm in ('N', 'G'), 'fixture only')
    with tempfile.TemporaryDirectory(prefix='k5-replay-') as t:
        folder = Path(t).resolve()
        revision, raw, tracked, labels = reference(folder / 'stage', name, arm)
        if disk is None:
            disk, pages = raw, split_pages(raw)
        check(disk == raw and pages == split_pages(raw), 'unbound bytes or page')
        if not raw:
            return revision, tracked, labels, {}
        read = join_pages(pages)
        check(read == raw, 'read mismatch')
        return revision, tracked, labels, {route: restore(folder / route, revision, name, value)
                                           for route, value in [('disk', disk), ('read', read)]}
