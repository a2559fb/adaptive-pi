// Outside the children: no Pi runtime, no real config and no session discovery.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const repo = resolve(import.meta.dirname, '../..');
const load = p => JSON.parse(readFileSync(join(repo, p)));
const hash = p => createHash('sha256').update(readFileSync(join(repo, p))).digest('hex');
const scripts = ['linear', 'reopen', 'fork', 'steer', 'follow', 'tool', 'clone', 'change'];
const stages = ['before', 'user_end', 'gap', 'linked', 'stream', 'abort', 'complete'];
const cases = [];
for (const mode of ['off', 'refs', 'indexed']) for (const script of scripts) {
  for (const arm of ['base', 'probe']) cases.push({ mode, script, arm, phase: 'normal' });
}
for (const mode of ['refs', 'indexed']) for (const script of stages) cases.push({ mode, script, arm: 'probe', phase: 'stop' });

function bindings() {
  const plan = 'docs/v1.10-env-i6-plan.md', first = 'experiments/data/v1.10/i5.json', second = 'experiments/data/v1.10/i5-controls.json';
  const sdk = 'node_modules/@earendil-works/pi-coding-agent/dist/core/';
  const paths = [plan, first, second, sdk + 'sdk.js', sdk + 'extensions/runner.js', 'node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js',
    ...['audit_i6.mjs', 'i6-link.mjs', 'i6-host.mjs', 'i6-check.mjs', 'i6-controls.mjs', 'i6_verify.py'].map(n => 'experiments/v1.10/' + n)];
  const hashes = Object.fromEntries(paths.map(p => [p, hash(p)]));
  const locked = ['3c224977fa9ef3e7d84d50831f07a19fe098181e4d39a684840bb90efb01647a',
    '401b2e0ee096428cf7344388f15c93c4aa7710af2f5fe2d57baa2b6c62daca36',
    '847122f18f2e0d75887aae263d25a59d3731028c25c0801442f00eb358bb85f5',
    '3a7c93000e0f84b4', '814277a2f35bb22b', '804c6b15e67f265c'];
  locked.forEach((digest, i) => assert.ok(hashes[paths[i]].startsWith(digest), paths[i]));
  for (const data of [load(first), load(second)]) {
    for (const [path, expected] of Object.entries(data.hashes)) assert.equal(hash(path), expected, path);
  }
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(load(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  return { hashes, reference: load(first).reference };
}

async function audit() {
  const fixed = bindings();
  const root = mkdtempSync(join(tmpdir(), 'i6-'));
  try {
    const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', fixed.reference, '--', 'src', 'package.json', 'package-lock.json');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    const allowed = [import.meta.dirname, join(repo, 'src'), join(repo, 'package.json'), join(repo, 'node_modules'),
      '/usr/bin', '/bin', '/dev/null'];
    for (let dir = root; ; dir = dirname(dir)) {
      for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, name);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        allowed.push(path);
      }
      if (dir === dirname(dir)) break;
    }
    const spawn = promisify(execFile);
    const child = async (cwd, args) => {
      const { stdout, stderr } = await spawn(process.execPath, ['--no-warnings', '--permission', '--allow-fs-write=' + cwd,
        ...[cwd, ...allowed].map(p => '--allow-fs-read=' + p), ...args],
      { cwd, env: { ...env, HOME: cwd, TMPDIR: cwd }, timeout: 45000, encoding: 'utf8' });
      assert.equal(stderr, '');
      return stdout;
    };
    async function writeCase(i, retry) {
      const { mode, script, arm, phase } = cases[i];
      const cwd = join(root, 'case-' + i);
      if (!retry) mkdirSync(cwd);
      const part = retry ? 'retry' : phase;
      const out = await child(cwd, ['--allow-child-process', join(import.meta.dirname, 'i6-host.mjs'), mode, arm, script, part]);
      assert.equal(out, '');
      const data = JSON.parse(readFileSync(join(cwd, part + '.json')));
      const expected = part !== 'stop' ? [] : stages.indexOf(script) < 5 ? stages.slice(0, stages.indexOf(script) + 1) : [...stages.slice(0, 5), script];
      assert.deepEqual(data.stages, expected);
    }
    async function run(retry) {
      const jobs = cases.map((_, i) => i).filter(i => !retry || cases[i].phase === 'stop');
      for (let i = 0; i < jobs.length; i += 4) {
        // Don't clean up a directory while another writer is still using it.
        const result = await Promise.allSettled(jobs.slice(i, i + 4).map(index => writeCase(index, retry)));
        for (const item of result) if (item.status === 'rejected') throw item.reason;
      }
      return JSON.parse(await child(root, [import.meta.filename, '--recover', retry ? 'retry' : 'initial']));
    }
    const check = (data, prefixes = null) => JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B',
      join(import.meta.dirname, 'i6_verify.py'), '--files'], { cwd: root, env, timeout: 30000, encoding: 'utf8',
      input: JSON.stringify({ data, prefixes }) }));
    const initial = await run(false);
    const prefixes = check(initial);
    const again = await run(true);
    assert.equal(check(again, prefixes), true);
    const { normal, stops, controls } = initial;
    const retry = again.stops;
    assert.equal(normal.length, 24);
    assert.equal(stops.length, 14);
    assert.equal(retry.length, 14);
    for (const [i, r] of retry.entries()) {
      assert.equal(r.oldOrigin, stops[i].oldOrigin);
      assert.deepEqual(r.scores[0], stops[i].scores[0]);
    }
    const complete = normal.every(r => r.scores.every(s => !s.eligible || s.P === 'exact'));
    const gap = stops.some(r => r.firstUser && !r.oldOrigin);
    const misjoin = normal.some(r => r.scores.some(s => s.L === 'wrong'));
    assert.deepEqual(bindings(), fixed);
    console.log(JSON.stringify({ study: 'ENV-I6', ...fixed, model_requests: 0, natural_tasks: 0, production_change: false,
      verified_raw_files: true, matching_pairs: normal.length, normal, stops, retry, controls,
      decision: { normal: complete ? 'FIXTURE_ONLY' : 'INCOMPLETE', timeline: gap ? 'STOP_INCOMPLETE' : 'UNPROVEN',
        last_equal: misjoin ? 'STOP_WRONG_OCCURRENCE' : 'UNPROVEN', production: 'NO_CHANGE' } }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[2] === '--recover') {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.permission.has('child'), false);
  assert.equal(process.env.HOME, process.cwd());
  const { recover } = await import('./i6-check.mjs');
  const retry = process.argv[3] === 'retry';
  const data = recover(cases, retry);
  if (!retry) {
    const { controls } = await import('./i6-controls.mjs');
    data.controls = controls(process.cwd());
  }
  console.log(JSON.stringify(data));
} else await audit();
