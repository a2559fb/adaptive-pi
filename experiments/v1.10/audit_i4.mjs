// Parent verifies pins without loading the SDK. Children have empty homes; the
// SDK cohort never sees the artificial store-ID reuse cases or their outputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function runChild(entry, args = []) {
  const repo = resolve(import.meta.dirname, '../..');
  const root = mkdtempSync(join(tmpdir(), 'i4-'));
  try {
    const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: root, TMPDIR: root, PI_OFFLINE: '1' };
    const allowed = [root, import.meta.dirname, join(repo, 'package.json'), join(repo, 'src'), join(repo, 'node_modules'),
      '/usr/bin', '/bin', '/dev/null'];
    for (let dir = dirname(root); ; dir = dirname(dir)) {
      for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, name);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        allowed.push(path);
      }
      if (dirname(dir) === dir) break;
    }
    return JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
      ...allowed.map(p => '--allow-fs-read=' + p), '--allow-fs-write=' + root, entry, ...args],
    { cwd: root, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'inherit'] }));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function audit() {
  const repo = resolve(import.meta.dirname, '../..');
  const read = path => readFileSync(join(repo, path));
  const sha = path => createHash('sha256').update(read(path)).digest('hex');
  const plan = 'docs/v1.10-env-i4-plan.md';
  const prior = 'experiments/data/v1.10/i3.json', ctrl = 'experiments/data/v1.10/i3-controls.json';
  const files = [plan, prior, ctrl, ...['audit_i4', 'i4-samples', 'i4-sources', 'i4-session'].map(n => `experiments/v1.10/${n}.mjs`)];
  const hashes = Object.fromEntries(files.map(path => [path, sha(path)]));
  assert.equal(hashes[plan], '1594a9a5a5489c860c8a4029ca142221670e3d4d9ba789ea4d5dec4b78df57dd');
  assert.equal(hashes[prior], '66002839e5939fd7003dafbe868632fe1bd88492e68e527d2cebf888247e0abe');
  assert.equal(hashes[ctrl], '216f59cebfd9f9a8e9218f6b2661d1f4b7fedd205f957bc8e8508e8ea9ecb60d');
  const { reference } = JSON.parse(read(prior));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('diff', '--quiet', reference, '--', 'src', 'package.json', 'package-lock.json');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(JSON.parse(read(`node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
  }
  const { sources, revisions } = runChild(import.meta.filename, ['--sources']);
  const journal = runChild(join(import.meta.dirname, 'i4-session.mjs'));
  const totals = Object.fromEntries(['opens', 'frames', 'calls', 'receipts'].map(k =>
    [k, journal.reduce((n, row) => n + row.counts[k], 0)]));
  assert.equal(journal.length, 12);
  assert.equal(totals.calls, totals.receipts);
  const ambiguous = Object.entries(sources).filter(([, { N }]) => {
    const same = N.same_as_stable;
    return same.reads && same.first && same.after && same.continuation && !N.original_line_preserved;
  }).map(([s]) => s);
  const limits = { cannot_infer_old_line_from_first_and_current: ambiguous,
    same_observations_despite_recreation: Object.entries(sources).filter(([, { R }]) =>
      Object.values(R.same_as_stable).every(Boolean)).map(([s]) => s),
    event_ref_shared_across_contents: journal.some(r => r.shared_event_refs > 0),
    multiple_occurrences_per_content: journal.some(r => r.multiplicities.some(n => n > 1)) };
  console.log(JSON.stringify({ study: 'ENV-I4', reference, hashes, model_requests: 0, natural_tasks: 0,
    production_change: false, sources, revisions, journal, totals, limits }, null, 2));
}

if (process.argv[2] === '--sources') {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(process.cwd(), process.env.TMPDIR);
  const { sourceMatrix, revisions } = await import('./i4-sources.mjs');
  console.log(JSON.stringify({ sources: await sourceMatrix(process.cwd()), revisions: await revisions(process.cwd()) }));
} else audit();
