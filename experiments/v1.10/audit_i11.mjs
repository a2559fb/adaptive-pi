// The child can read the locked examples and the SDK but cannot start another
// process, connect to a network, or read user configuration. No SDK providers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '../..');
const reference = 'edb864344f725a871e55a2b76da6156bc9e2d89a';
const pkg = 'node_modules/@earendil-works/pi-coding-agent/';
const core = pkg + 'dist/core/';
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function bindings() {
  const hashes = {
    'docs/v1.10-env-i11-plan.md': '4dcc2d9ddbdc869e1b96f914e54cde156f6e1ad23dc4429b0806f93927e266cb',
    'experiments/data/v1.10/i10.json': 'be499f90ad1b2f6e9529d6810bb48501683c1557c6bc5c7f8da0c14c8be93138',
    [pkg + 'examples/extensions/jev-router.ts']: 'cf2c9ef4baf9233faa133e99255786b00518cb4977d068c811a11b3c96f0a2d6',
    [pkg + 'docs/virtual-models.md']: '5ab04dee3b3712b317522bb0784e28a3fef2e6b7fe1aeb1c1ca27778685a38f7',
    [core + 'session-manager.js']: 'df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8',
    [core + 'messages.js']: '47736f10fc5853e140a065b7acef7a9e59d85818b82678150b9a921f9ca0308b',
    [core + 'virtual-models.js']: '83f1a9caa7bcd4cbf1ac84c157b0eeb2d5009f85a7f6f4265383b5e2edc323a5',
    [core + 'model-runtime.js']: 'e1fda34a4e82e1062442b7bda82d8cf7d443cbf4a8a05d5d7a1b7bfa3111f0f5',
    'node_modules/@earendil-works/pi-ai/dist/models.js': '9ae4c0e59640369a510d9c88875808db3bf0502719c490848a5f5f0dd5197ee5',
  };
  for (const [path, sha] of Object.entries(hashes)) assert.equal(digest(join(root, path)), sha, path);
  for (const name of ['audit_i11.mjs', 'i11-samples.mjs', 'i11-input.mjs', 'i11-host.mjs', 'i11_verify.py']) {
    hashes['experiments/v1.10/' + name] = digest(join(import.meta.dirname, name));
  }
  for (const name of ['pi-coding-agent', 'pi-ai']) {
    const path = join(root, 'node_modules/@earendil-works', name, 'package.json');
    assert.equal(JSON.parse(readFileSync(path)).version, '1.10.0');
  }
  return hashes;
}
function destination(args) {
  if (args.length === 0) return undefined;
  assert.ok(args.length === 2 && args[0] === '--retain' && isAbsolute(args[1]), 'expected --retain /private/new-batch');
  const target = resolve(args[1]);
  assert.equal(realpathSync(dirname(target)), dirname(target));
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined, 'refuse to reuse a batch');
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    assert.ok(dir !== root && !lstatSync(join(dir, '.git'), { throwIfNoEntry: false }), 'no retention in Git');
    if (dir === dirname(dir)) break;
  }
  return target;
}
function retain(folder, output, target) {
  const files = ['audit.csv', ...Array.from({ length: 26 }, (_, i) => `${i}.json.gz`)];
  assert.deepEqual(readdirSync(folder).sort(), files.slice().sort());
  for (const name of files) {
    const file = join(folder, name);
    assert.ok(lstatSync(file).isFile());
    const bytes = readFileSync(file);
    const text = (name.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
    assert.ok(!text.includes(root) && !/apiKey|Bearer\s+|\/home\/|\/Users\//i.test(text), 'unexpected identity or credential');
  }
  mkdirSync(target, { mode: 0o700 });
  for (const file of files) {
    copyFileSync(join(folder, file), join(target, file), constants.COPYFILE_EXCL);
    assert.equal(digest(join(folder, file)), digest(join(target, file)));
  }
  writeFileSync(join(target, 'result.json'), output, { flag: 'wx' });
  const entries = [...files, 'result.json'].map(name => `${digest(join(target, name))}  ${name}\n`);
  writeFileSync(join(target, 'SHA256SUMS'), entries.join(''), { flag: 'wx' });
}
process.umask(0o077);
const target = destination(process.argv.slice(2));
const hashes = bindings();
const cwd = mkdtempSync(join(tmpdir(), 'i11-'));
try {
  const env = { HOME: cwd, TMPDIR: cwd, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  git('diff', '--quiet', reference, '--', 'src', 'package.json', 'package-lock.json');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
  const options = { cwd, env, encoding: 'utf8', timeout: 60000, stdio: ['pipe', 'pipe', 'inherit'] };
  const reads = [cwd, import.meta.dirname, join(root, 'node_modules'), join(root, 'package.json')];
  const input = execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-fs-write=' + cwd,
    ...reads.map(p => '--allow-fs-read=' + p), join(import.meta.dirname, 'i11-host.mjs')], options);
  const checked = execFileSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, 'i11_verify.py'), '--files'],
    { ...options, input });
  assert.equal(checked.trim(), 'OK');
  const rows = JSON.parse(input);
  assert.equal(rows.length, 26);
  const profiles = [], table = new Map();
  for (const row of rows) for (const router of ['J', 'T']) {
    for (const [arm, score] of Object.entries(row[router])) {
      const key = JSON.stringify(score);
      if (!table.has(key)) { table.set(key, profiles.length); profiles.push(score); }
      row[router][arm] = table.get(key);
    }
  }
  assert.deepEqual(bindings(), hashes);
  const output = JSON.stringify({ study: 'ENV-I11', reference, hashes, model_requests: 0, natural_tasks: 0,
    production_change: false, verified_files: true, rows, profiles }, null, 2) + '\n';
  if (target) retain(join(cwd, 'checks'), output, target);
  process.stdout.write(output);
} finally { rmSync(cwd, { recursive: true, force: true }); }
