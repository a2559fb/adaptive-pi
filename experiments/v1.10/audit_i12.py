"""Run only the isolated worker. No provider, model, or classifier calls."""
import argparse
import gzip
import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i12_sandbox import HERE, ROOT, SDK, check, digest, run
from i12_verify import DESIGN, reconstruct

REFERENCE = '58693a380f96d67a353417276b9ee825f9a65f98'


def bindings():
    core = SDK + '/dist/core/'
    agent = 'node_modules/@earendil-works/pi-agent-core/dist/'
    hashes = {
        'docs/v1.10-env-i12-plan.md': '0e757e4014a9e63f69c9d7a81154b9c0aa4ca0115f3e7af4ea7b3c7deac9e4ca',
        'experiments/data/v1.10/i11.json': '3976cac15ad7f09ed2fd79717e0247d0c58a4e6b42a4f5bae90211200fe4efe6',
        'experiments/data/v1.10/i11-controls.json': '0139c4b8146f1b6c7f0c083ae03b0b7d8b240ba40ee34c857b31ae1014ae2cdd',
        core + 'extensions/loader.js': '2e70ac3372a837139221b994a99e8430e5ef36efc3dc3b8d21de1fe186bbc461',
        core + 'sdk.js': '3a7c93000e0f84b4e6c8460dfdc3aab0f823bd6490cc1cf36183e5677feffb18',
        core + 'settings-defaults.js': '7f18729ef8814dcbe6da7f021385961d7fe7519ad726a85f068cbd4d0b4f04ab',
        core + 'settings-manager.js': '085b382b0f94c4fcbcdefcd7085edb36821362f8460c80c3127b13cf42aa403c',
        agent + 'agent-loop.js': '804c6b15e67f265cb1fe5f09b4e0c7a3fd502e3e5f086ae0378ca6864436b75e',
        agent + 'agent.js': 'f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c',
        'node_modules/@earendil-works/pi-ai/dist/utils/retry.js': '63aa19ba9d4ccfea40b329747a5be0ec384b28a678579c393c4f1120dc5caa05',
    }
    for group in [hashes, *(json.loads((ROOT / f'experiments/data/v1.10/{n}.json').read_bytes())['hashes'] for n in ('i11', 'i11-controls'))]:
        for name, expected in group.items():
            check(digest(ROOT / name) == expected, name)
    for name in ('audit_i12.py', 'i12_sandbox.py', 'i12_verify.py', 'i12-host.mjs', 'i12-events.mjs', 'i12-stimulus.mjs'):
        hashes['experiments/v1.10/' + name] = digest(HERE / name)
    check(json.loads((ROOT / SDK / 'package.json').read_bytes())['version'] == '1.10.0', 'SDK version')
    return hashes


def collect(tmp, private):
    for i in range(len(DESIGN)):
        base = tmp / f'case-{i}'
        [source] = (base / 'sessions').glob('*.jsonl')
        trace = json.loads(gzip.decompress((tmp / 'checks' / f'{i}.json.gz').read_bytes()))
        check(source.read_bytes() == trace['sources'][-1].encode(), 'raw session')
        cwd = base / 'project'
        db = sqlite3.connect((cwd / '.adaptive-pi/memory.sqlite').as_uri() + '?mode=ro', uri=True)
        db.row_factory = sqlite3.Row
        try:
            [record] = db.execute("SELECT * FROM memory_records WHERE kind='semantic'").fetchall()
            trace['record'] = dict(record)
            [hit] = db.execute("SELECT record_id FROM memory_records_fts WHERE memory_records_fts MATCH 'dunelight' AND kind='semantic'").fetchall()
            check(hit[0] == record['id'], 'indexed source')
        finally:
            db.close()
        trace['written'] = (cwd / 'result.txt').exists()
        if trace['written']:
            check((cwd / 'result.txt').read_bytes() == b'clover', 'written bytes')
        check((cwd / 'source.txt').read_bytes() == b'thistle', 'source bytes')
        with (private / f'{i}.json.gz').open('xb') as out:
            out.write(gzip.compress(json.dumps(trace).encode(), mtime=0))
    packet, csv = reconstruct(private)
    return dict(study='ENV-I12', provider_calls=0, **packet), csv


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--retain', type=Path)
    sys.stdout.buffer.write(run('i12-host.mjs', REFERENCE, len(DESIGN), collect, bindings, parser.parse_args().retain))
