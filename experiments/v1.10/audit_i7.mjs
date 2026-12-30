// No SDK or personal configuration in the outer process. Pipe transient
// verification material directly between the two isolated local checkers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const read = path => JSON.parse(readFileSync(join(repo, path)));
const sha = path => createHash('sha256').update(readFileSync(join(repo, path))).digest('hex');
function provenance() {
  const locked = {
    'docs/v1.10-env-i7-plan.md': '20c4837f6bae28855377c77c7fa2d538b2e9317c6de4d65a22d817c5f4286330',
    'experiments/data/v1.10/i6.json': 'f37fceb0ce37cdf67a850b2085c0e6ce872690edd93ed8a8dd116ab1d651079b',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js': 'df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8',
    'node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/session-selector-search.js':
      '45104ee97cff4995f7e419e97af67152723e868823817ea511971e874c9fc137',
    'experiments/v1.10/i5-tree.mjs': '2c6373d142375d0526949f665ce8ab0cc1c6d991c4ea71a6138c687ab3757bec',
  };
  for (const [path, expected] of Object.entries(locked)) assert.equal(sha(path), expected, path);
  const prior = read('experiments/data/v1.10/i6.json');
  for (const [path, expected] of Object.entries(prior.hashes)) assert.equal(sha(path), expected, path);
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(read(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  for (const name of ['audit_i7.mjs', 'i7-lookup.mjs', 'i7-samples.mjs', 'i7-measure.mjs', 'i7_verify.py']) {
    const path = 'experiments/v1.10/' + name;
    locked[path] = sha(path);
  }
  const earlier = { uniqueResend: 0, repeatedMissingOrigin: 0, repeatedWithOrigin: 0 };
  for (const row of prior.retry) {
    assert.deepEqual(row.scores.slice(1).map(e => e.first), [true, false]);
    if (!row.firstUser) {
      assert.equal(row.oldOrigin, false);
      earlier.uniqueResend++;
    } else if (!row.oldOrigin) earlier.repeatedMissingOrigin++;
    else earlier.repeatedWithOrigin++;
  }
  return { hashes: locked, reference: prior.reference, earlier };
}
function audit() {
  const inputs = provenance();
  const root = mkdtempSync(join(tmpdir(), 'i7-'));
  try {
    const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', inputs.reference, '--', 'src', 'package.json', 'package-lock.json');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    const options = { cwd: root, env, encoding: 'utf8', timeout: 45000, stdio: ['pipe', 'pipe', 'inherit'] };
    const bytes = execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-fs-write=' + root,
      ...[root, import.meta.dirname, join(repo, 'src'), join(repo, 'package.json'), join(repo, 'node_modules')].map(p => '--allow-fs-read=' + p),
      import.meta.filename, '--worlds'], options);
    const check = execFileSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, 'i7_verify.py'), '--files'],
      { ...options, input: bytes });
    assert.equal(check.trim(), 'OK');
    // No raw entry identifiers, file names, timestamps or block hashes escape.
    const worlds = JSON.parse(bytes).map(w => w.data);
    assert.deepEqual(provenance(), inputs);
    const decisions = Object.fromEntries([...('PNREG')].map(arm => {
      const failed = worlds.some(world => world.rows.some(r => r.methods[arm].extra || r.methods[arm].missed));
      return [arm, failed ? 'STOP_INCOMPLETE' : 'FIXTURE_ONLY'];
    }));
    console.log(JSON.stringify({ study: 'ENV-I7', ...inputs, model_requests: 0, production_change: false,
      natural_tasks: 0, verified_files: true, worlds, decisions, origin: 'NOT_IDENTIFIABLE' }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[2] === '--worlds') {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.permission.has('child'), false);
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(process.cwd(), process.env.TMPDIR);
  assert.equal(process.env.PI_OFFLINE, '1');
  const { measure } = await import('./i7-measure.mjs');
  const worlds = [];
  for (const padding of [0, 128]) worlds.push(await measure(process.cwd(), padding));
  console.log(JSON.stringify(worlds));
} else audit();
