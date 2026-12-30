// Reproduce the closed I9 batch first. Do not import or patch its launcher:
// here the files must survive long enough for one extra process to open them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const core = 'node_modules/@earendil-works/pi-coding-agent/dist/core/';
const prior = 'experiments/data/v1.10/i9.json';
function bindings() {
  const hashes = {
    'docs/v1.10-env-i9-controls.md': '0564656376100660c5da968a6b215324d940a7d374b4e89e848adcaa03ec2513',
    [prior]: '1e16fee613ccf64f0472e8bab22979ec390b4d8cf988cc6e6f29de69f17a41c0',
    [core + 'compaction/compaction.js']: '8a2fe48e5d783b1e3f679cf625d1b691db3a17f7c3df3bbd537888b07df08feb',
    [core + 'compaction/utils.js']: '68409c9ac824176e86be7a3a922dbc77dae77da8b612039c235eac7de6c6931d',
    [core + 'settings-manager.js']: '085b382b0f94c4fcbcdefcd7085edb36821362f8460c80c3127b13cf42aa403c',
    [core + 'settings-defaults.js']: '7f18729ef8814dcbe6da7f021385961d7fe7519ad726a85f068cbd4d0b4f04ab',
  };
  const read = file => JSON.parse(readFileSync(join(repo, file)));
  const before = read(prior);
  for (const group of [hashes, before.hashes, read('experiments/data/v1.10/i8.json').hashes]) {
    for (const [name, expected] of Object.entries(group)) assert.equal(sha(join(repo, name)), expected, name);
  }
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(read(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  for (const name of ['audit_i9_controls.mjs', 'i9-compact.mjs', 'i9_compact_verify.py']) {
    hashes['experiments/v1.10/' + name] = sha(join(import.meta.dirname, name));
  }
  return { before, hashes };
}
const { before, hashes } = bindings();
const root = mkdtempSync(join(tmpdir(), 'i9-compact-'));
try {
  const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('diff', '--quiet', before.reference, '--', 'src', 'package.json', 'package-lock.json');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
  const reads = [root, import.meta.dirname, join(repo, 'src'), join(repo, 'package.json'), join(repo, 'node_modules'),
    '/usr/bin', '/bin', '/dev/null'];
  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
      const path = join(dir, name);
      assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
      reads.push(path);
    }
    if (dir === dirname(dir)) break;
  }
  const options = { cwd: root, env, encoding: 'utf8', timeout: 60000, stdio: ['pipe', 'pipe', 'inherit'] };
  const host = name => JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
    '--allow-fs-write=' + root, ...reads.map(p => '--allow-fs-read=' + p), join(import.meta.dirname, name)], options));
  const verify = (file, data) => assert.equal(execFileSync('/usr/bin/python3', ['-B', '-I', join(import.meta.dirname, file),
    '--files'], { ...options, input: JSON.stringify(data) }).trim(), 'OK');
  const original = host('i9-host.mjs');
  assert.deepEqual(original, before.rows.map(r => ({ ...r, scores: Object.fromEntries(
    Object.entries(r.scores).map(([arm, n]) => [arm, before.profiles[n]])) })));
  verify('i9_verify.py', original);
  const digests = original.map((_, i) => {
    const dir = join(root, 'case-' + i, 'sessions');
    const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    return sha(join(dir, files[0]));
  });
  const result = host('i9-compact.mjs');
  verify('i9_compact_verify.py', { ...result, digests });
  const profiles = [...new Set(result.rows.map(row => JSON.stringify(row.padded)))];
  const rows = result.rows.map(row => ({ ...row, padded: profiles.indexOf(JSON.stringify(row.padded)) }));
  assert.deepEqual(bindings().hashes, hashes);
  console.log(JSON.stringify({ study: 'ENV-I9-controls', hashes, reference: before.reference, production_change: false,
    model_requests: 0, natural_tasks: 0, verified_files: true, streams: result.streams, rows,
    profiles: profiles.map(s => JSON.parse(s)) }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
