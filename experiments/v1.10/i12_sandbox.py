"""Shared local isolation and write-once retention for synthetic SDK observations."""
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SDK = 'node_modules/@earendil-works/pi-coding-agent'


def check(ok, detail):
    if not ok:
        raise ValueError(detail)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def destination(dest):
    if dest is None:
        return
    check(dest.is_absolute() and dest.parent.resolve(strict=True) == dest.parent and
          not dest.exists() and not dest.is_symlink() and dest.name not in ('', '.', '..'), 'require new private batch')
    check(not any(p == ROOT or os.path.lexists(p / '.git') for p in dest.parents), 'no retention in Git')


def retain(folder, dest, result, size):
    files = ['audit.csv', *[f'{i}.json.gz' for i in range(size)]]
    check(sorted(p.name for p in folder.iterdir()) == sorted(files), 'private allowlist')
    for name in files:
        source = folder / name
        check(source.is_file() and not source.is_symlink(), 'private file')
        data = source.read_bytes()
        raw = gzip.decompress(data) if name.endswith('.gz') else data
        check(str(ROOT).encode() not in raw and not re.search(rb'fixture-only|apiKey|Bearer\s+|\x2fhome/|\x2fUsers/', raw, re.I), 'private paths or credentials')
    destination(dest)
    dest.mkdir(mode=0o700)
    for name in files:
        with (dest / name).open('xb') as saved:
            saved.write((folder / name).read_bytes())
        check(digest(folder / name) == digest(dest / name), 'retained file')
    with (dest / 'result.json').open('xb') as out:
        out.write(result)
    with (dest / 'SHA256SUMS').open('x') as out:
        for name in files + ['result.json']:
            out.write(f'{digest(dest / name)}  {name}\n')


def run(worker, baseline, size, collect, bindings, dest):
    os.umask(0o077)
    destination(dest)
    locks = bindings()
    with tempfile.TemporaryDirectory(prefix='env-i12-') as folder:
        tmp = Path(folder).resolve()
        package = tmp / 'local-package'
        package.symlink_to(ROOT / SDK, target_is_directory=True)
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', PI_PACKAGE_DIR=str(package),
                   LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin', GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
        subprocess.run(['git', 'diff', '--quiet', baseline, '--', 'src', 'package.json', 'package-lock.json'], cwd=ROOT, env=env, check=True)
        check(not subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard', '--', 'src'], cwd=ROOT, env=env), 'unexpected sources')
        reads = [tmp, HERE, ROOT / 'src', ROOT / 'package.json', ROOT / 'node_modules', '/usr/bin', '/bin', '/dev/null']
        for parent in [tmp, *tmp.parents]:
            for name in ('AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'):
                path = parent / name
                check(not os.path.lexists(path), 'choose a clean TMPDIR')
                reads.append(path)
        args = ['node', '--no-warnings', '--permission', '--allow-child-process', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE / worker)]
        check(subprocess.check_output(args, cwd=tmp, env=env, timeout=90).strip() == str(size).encode(), 'worker incomplete')
        private = tmp / 'verified'
        private.mkdir()
        packet, ledger = collect(tmp, private)
        with (private / 'audit.csv').open('xb') as out:
            out.write(ledger)
        check(locks == bindings(), 'changed source')
        result = (json.dumps(dict(reference=baseline, hashes=locks, verified_files=True, natural_tasks=0,
                                  production_change=False, model_requests=0, **packet), indent=2) + '\n').encode()
        if dest:
            retain(private, dest, result, size)
        return result
