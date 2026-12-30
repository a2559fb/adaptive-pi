// ENV-I10. By default all synthetic source material is removed. --retain is
// opt-in and only accepts a NEW, private directory outside any Git worktree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const reference = '4c5b26322aa7d9ad31651b4010ac4845f5c663d5';
const priorPath = 'experiments/data/v1.10/i9.json';
const read = file => JSON.parse(readFileSync(join(repo, file)));
function bindings() {
  const core = 'node_modules/@earendil-works/pi-coding-agent/dist/core/';
  const agent = 'node_modules/@earendil-works/pi-agent-core/dist/';
  const hashes = {
    'docs/v1.10-env-i10-plan.md': '3cd73b8ddf357eb8205f96235d1d3e9f8fed69b0ed5708198806824e60ccae1c',
    [priorPath]: '1e16fee613ccf64f0472e8bab22979ec390b4d8cf988cc6e6f29de69f17a41c0',
    'experiments/data/v1.10/i9-controls.json': 'd8fef3322bbd97a5cb9254107e693084a0f50763201ea746051263c37a10dab5',
    [core + 'virtual-models.js']: '83f1a9caa7bcd4cbf1ac84c157b0eeb2d5009f85a7f6f4265383b5e2edc323a5',
    [core + 'model-runtime.js']: 'e1fda34a4e82e1062442b7bda82d8cf7d443cbf4a8a05d5d7a1b7bfa3111f0f5',
    [core + 'sdk.js']: '3a7c93000e0f84b4e6c8460dfdc3aab0f823bd6490cc1cf36183e5677feffb18',
    [core + 'session-manager.js']: 'df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8',
    [agent + 'agent.js']: 'f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c',
    [agent + 'agent-loop.js']: '804c6b15e67f265cb1fe5f09b4e0c7a3fd502e3e5f086ae0378ca6864436b75e',
  };
  for (const group of [hashes, ...['i9', 'i9-controls', 'i8'].map(id => read(`experiments/data/v1.10/${id}.json`).hashes)]) {
    for (const [file, hex] of Object.entries(group)) assert.equal(sha(join(repo, file)), hex, file);
  }
  for (const pkg of ['pi-coding-agent', 'pi-agent-core', 'pi-ai']) {
    assert.equal(read(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  for (const name of ['audit_i10.mjs', 'i10-host.mjs', 'i10-views.mjs', 'i10_verify.py']) {
    hashes['experiments/v1.10/' + name] = sha(join(import.meta.dirname, name));
  }
  return hashes;
}
function destination(args) {
  if (!args.length) return undefined;
  assert.ok(args.length === 2 && args[0] === '--retain' && isAbsolute(args[1]), 'expected --retain /private/new-batch');
  const target = resolve(args[1]);
  assert.equal(realpathSync(dirname(target)), dirname(target), 'require a canonical existing parent');
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined, 'refuse to reuse a batch');
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    assert.ok(dir !== repo && !existsSync(join(dir, '.git')), 'no retention in a project repository');
    if (dir === dirname(dir)) break;
  }
  return target;
}
function retain(folder, output, target, seeds) {
  const files = ['audit.csv', ...seeds.map(i => `seed-${i}.json.gz`), ...Array.from({ length: 120 }, (_, i) => i + '.json.gz')];
  assert.deepEqual(readdirSync(folder).sort(), files.slice().sort());
  for (const file of files) {
    const path = join(folder, file);
    assert.ok(lstatSync(path).isFile());
    const raw = readFileSync(path);
    const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8');
    assert.ok(!text.includes(repo) && !/fixture-only|apiKey|Bearer\s+|\/home\/|\/Users\//i.test(text), 'unexpected path or credential in trace');
  }
  mkdirSync(target, { mode: 0o700 });
  for (const file of files) {
    const source = join(folder, file);
    copyFileSync(source, join(target, file), constants.COPYFILE_EXCL);
    assert.equal(sha(source), sha(join(target, file)));
  }
  writeFileSync(join(target, 'result.json'), output, { flag: 'wx' });
  const manifest = [...files, 'result.json'].map(f => `${sha(join(target, f))}  ${f}\n`).join('');
  writeFileSync(join(target, 'SHA256SUMS'), manifest, { flag: 'wx' });
}

process.umask(0o077);
const target = destination(process.argv.slice(2));
const hashes = bindings(), prior = read(priorPath);
const root = mkdtempSync(join(tmpdir(), 'i10-'));
try {
  // Pi embeds absolute documentation paths in the system entry. Give the
  // unchanged installed package a disposable address before any session opens.
  const localPackage = join(root, 'local-package');
  symlinkSync(join(repo, 'node_modules/@earendil-works/pi-coding-agent'), localPackage, 'dir');
  const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PI_PACKAGE_DIR: localPackage,
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('diff', '--quiet', reference, '--', 'src', 'package.json', 'package-lock.json');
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
  const options = { cwd: root, env, encoding: 'utf8', timeout: 120000, stdio: ['pipe', 'pipe', 'inherit'] };
  const host = name => JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
    '--allow-fs-write=' + root, ...reads.map(p => '--allow-fs-read=' + p), join(import.meta.dirname, name)], options));
  const verify = (name, data) => assert.equal(execFileSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, name),
    '--files'], { ...options, input: JSON.stringify(data) }).trim(), 'OK');
  const original = host('i9-host.mjs');
  assert.deepEqual(original, prior.rows.map(r => ({ ...r, scores: Object.fromEntries(
    Object.entries(r.scores).map(([arm, n]) => [arm, prior.profiles[n]])) })));
  verify('i9_verify.py', original);
  const seeds = original.flatMap((r, i) => (r.state === 'keep' && r.layout !== 'echo') ||
    (r.state === 'delete' && r.layout === 'mixed') ? [i] : []);
  assert.equal(seeds.length, 12);
  const digests = Object.fromEntries(seeds.map(i => {
    const dir = join(root, 'case-' + i, 'sessions');
    const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    return [i, sha(join(dir, files[0]))];
  }));
  const result = host('i10-host.mjs');
  verify('i10_verify.py', { ...result, digests });
  assert.deepEqual(bindings(), hashes);
  const header = { study: 'ENV-I10', reference, hashes, model_requests: 0, production_change: false,
    natural_tasks: 0, providerCalls: result.providerCalls, verified_files: true };
  // A single line per matched copy keeps the two paths together for review.
  const entries = Object.entries(header).map(([name, value]) => `  "${name}": ${JSON.stringify(value)}`);
  const lines = result.rows.map(row => '    ' + JSON.stringify(row));
  const output = '{\n' + entries.join(',\n') + ',\n  "rows": [\n' + lines.join(',\n') + '\n  ]\n}\n';
  assert.deepEqual(JSON.parse(output), { ...header, rows: result.rows });
  if (target) retain(join(root, 'checks'), output, target, seeds);
  process.stdout.write(output);
} finally { rmSync(root, { recursive: true, force: true }); }
