"""ENV-I18 offline preflight only. SDK traffic terminates at the fixture. No user configuration."""
import argparse
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import destination, retain
from i18_oracle import HERE, ROOT, SCRIPTS, check, digest, validate
from i18_ledger import Ledger

REFERENCE = '1d2e8f3cbb526ab012a7bf0424555cd3bdf54be7'
PUBLIC = ROOT/'experiments/data/v1.10/i18-preflight.json'
COMPLETE = [*SCRIPTS, 'mixed']
STOP = [400, 503, 'cut', 'missing', 'sum', 'duplicate', 'foreign', 'badTool', 'outside', 'parameters', 'revoke']
NAMES = COMPLETE+STOP


def bindings():
    paths = [ROOT/'docs/v1.10-env-i18-plan.md', ROOT/'experiments/data/v1.10/i17-live.json']
    paths += [HERE/n for n in ['i12_sandbox.py', 'i16-cases.json', 'i16-project.mjs', 'i16-sim.mjs', 'i16-flight.mjs',
              'i18-cases.json', 'i18-work.mjs', 'i18-run.mjs', 'i18-sim.mjs', 'i18-check.mjs', 'i18_ledger.py',
              'i18_oracle.py', 'audit_i18.py']]
    paths += [ROOT/'node_modules/@earendil-works'/file for file in ['pi-coding-agent/dist/core/model-runtime.js',
              'pi-coding-agent/dist/core/tools/read.js', 'pi-coding-agent/dist/core/tools/write.js',
              'pi-ai/dist/api/openai-responses.js', 'pi-ai/dist/api/openai-responses-shared.js']]
    paths.append(ROOT/'node_modules/openai/client.mjs')
    return {str(p.relative_to(ROOT)): digest(p) for p in paths}


def analyze(records, tmp=None):
    shapes = validate()
    check([r['name'] for r in records] == NAMES, 'coverage')
    complete, stops = [], []
    csv = ['script,attempt,bytes,hash']
    for rec in records:
        name, events = rec['name'], rec['events']
        attempts = [r for r in events if r['event'] == 'attempt']
        csv.extend(f"{name},{i},{r['bytes']},{r['hash']}" for i, r in enumerate(attempts))
        tree = tmp/str(name) if tmp else None
        if name in STOP:
            http = [r['status'] for r in events if r['event'] == 'http']
            end = [r for r in events if r['event'] == 'terminal']
            check(http == [name if type(name) is int else 200] and len(attempts) == 1 and
                  events[-1]['disposition'] == 'hold' and events[-1]['requests'] == 1 and
                  not any(r['event'] in ['finish','preview','results'] for r in events), 'stop evidence')
            check(len(end) == (0 if name in (400, 503, 'cut') else 2 if name == 'duplicate' else 1), 'stop count')
            if tree:
                check(not list(tree.glob('*/rules.ini')), 'unintended write')
            stops.append(dict(script=name, http=http[0], terminals=len(end), after=events[-1]['after']))
            continue
        ledger = Ledger(events, tree)
        rows = ledger.inspect()
        check(shapes.get(name, shapes['direct']) == ledger.shapes, 'independent requests')
        check(len(ledger.files) == 16 and ledger.spent == 628*ledger.ordinal, 'submissions')
        sums = {k: sum(row['cost'][k] for row in rows) for k in ['requestedPreviews','previews','readBytes','objects']}
        check(sums['previews'] == 16*sum(b.count('V') for b in SCRIPTS.get(name, [])), 'no implicit jobs')
        check(sums['requestedPreviews']-sums['previews'] == (16 if name == 'mixed' else 0), 'write wins')
        complete.append(dict(script=name, requests=ledger.ordinal, verifiedFiles=len(ledger.files), **sums))
    packet = dict(study='ENV-I18 preflight', reference=REFERENCE, hashes=bindings(), model_requests=0, natural_tasks=0,
                  production_change=False, task_effect=None, complete=complete, stops=stops)
    return (json.dumps(packet, indent=2)+'\n').encode(), ('\n'.join(csv)+'\n').encode()


def collect(dest):
    os.umask(0o077)
    destination(dest)
    locked = bindings()
    with tempfile.TemporaryDirectory(prefix='env-i18-') as folder:
        tmp = Path(folder).resolve()
        env = dict(HOME=str(tmp), TMPDIR=str(tmp), PI_OFFLINE='1', LANG='C.UTF-8', TZ='UTC', PATH='/usr/bin:/bin')
        reads = [tmp, HERE, ROOT/'package.json', ROOT/'node_modules']
        args = ['node', '--no-warnings', '--permission', f'--allow-fs-write={tmp}',
                *[f'--allow-fs-read={p}' for p in reads], str(HERE/'i18-check.mjs'), '--fixtures']
        raw = subprocess.check_output(args, cwd=tmp, env=env, timeout=60)
        records = list(map(json.loads, raw.splitlines()))
        result, csv = analyze(records, tmp)
        check(locked == bindings(), 'source drift')
        if dest:
            saved = tmp/'verified'
            saved.mkdir()
            for i, line in enumerate(raw.splitlines()):
                with (saved/f'{i}.json.gz').open('xb') as out:
                    out.write(gzip.compress(line, mtime=0))
            (saved/'audit.csv').write_bytes(csv)
            retain(saved, dest, result, len(NAMES))
        return result


def verify(folder):
    check(not folder.is_symlink(), 'symlink')
    names = {'audit.csv', 'result.json'} | {f'{i}.json.gz' for i in range(len(NAMES))}
    check({f.name for f in folder.iterdir()} == names | {'SHA256SUMS'} and
          all(f.is_file() and not f.is_symlink() for f in folder.iterdir()), 'archive files')
    for line in (folder/'SHA256SUMS').read_text().splitlines():
        h, f = line.split('  ')
        check(f in names and h == digest(folder/f), 'archive digest')
        names.remove(f)
    check(not names, 'incomplete manifest')
    records = [json.loads(gzip.decompress((folder/f'{i}.json.gz').read_bytes())) for i in range(len(NAMES))]
    result, csv = analyze(records)
    check(result == PUBLIC.read_bytes() == (folder/'result.json').read_bytes() and csv == (folder/'audit.csv').read_bytes(), 'rebuild')
    print('verified synthetic preflight:', len(records), 'scripts')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--retain', type=Path)
    mode.add_argument('--saved', type=Path)
    args = parser.parse_args()
    if args.saved:
        verify(args.saved)
    else:
        sys.stdout.buffer.write(collect(args.retain))
