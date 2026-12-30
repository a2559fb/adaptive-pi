// Do not import Pi until the isolated process has started.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';

const repo = resolve(import.meta.dirname, '../..');
const read = path => readFileSync(join(repo, path));
const sha = path => createHash('sha256').update(read(path)).digest('hex');
const file = 'experiments/manifests/adaptive-pi-v1.10-env.yaml';
const design = parse(read(file).toString());
assert.equal(sha(design.plan), design.plan_sha256);
assert.equal(sha(file), '2f301438f603bddfa3858f9c40564d150cfb19d8df33d232ad6880f20d5a90a0');
const plan = 'docs/v1.10-env0-plan.md';
assert.equal(sha(plan), 'a755d02c562c2cd2582fa58686517b15afd8d08dc5dcfd2ea8776dafce7bf87e');
const controls = 'docs/v1.10-env0-controls.md';
assert.equal(sha(controls), '1c306c066ba5b7bf85ce4f24afdd1a2a503441a45fd36f36b0492fb3ee9bae3a');
const contextPlan = 'docs/v1.10-env0-context.md';
assert.equal(sha(contextPlan), '82f15cd0d05b4202953e00cf1994ca6578ea7e0a3b7d5f878fc7f56127f51d30');
const variables = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const root = mkdtempSync(join(tmpdir(), 'env0-'));
try {
  const env = { ...variables, HOME: root, TMPDIR: root, PI_OFFLINE: '1' };
  // Guard against silently measuring a different extension. No dependency on the current branch tip.
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('diff', '--exit-code', '--quiet', design.reference_head, '--', 'package.json', 'package-lock.json', 'src');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
  const versions = Object.fromEntries(['pi-ai', 'pi-agent-core', 'pi-coding-agent'].map(pkg => {
    const { version } = JSON.parse(read(`node_modules/@earendil-works/${pkg}/package.json`));
    assert.equal(version, '1.10.0');
    return [pkg, version];
  }));
  // Pi's isolated worker checks these ancestor names even with no custom plugins.
  // Permit only checks for absent files, never silently include a local instruction.
  const absent = [];
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
      const path = join(dir, name);
      assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
      absent.push(path);
    }
    if (dirname(dir) === dir) break;
  }
  const report = execFileSync(process.execPath, [
    '--no-warnings', '--permission', '--allow-child-process', `--allow-fs-write=${root}`,
    ...[root, join(repo, 'node_modules'), join(repo, 'src'), join(repo, 'package.json'),
      import.meta.dirname, '/usr/bin', '/bin', '/dev/null', ...absent].map(path => '--allow-fs-read=' + path),
    join(import.meta.dirname, 'env0-host.mjs'),
  ], { cwd: root, env, encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'inherit'] });
  const paths = [plan, controls, contextPlan, design.plan, file, 'package-lock.json', ...['audit_env0', 'env0-host', 'env0-probes', 'env0-controls'].map(name => `experiments/v1.10/${name}.mjs`)];
  const { controls: extra, context, ...primary } = JSON.parse(report);
  assert.equal(createHash('sha256').update(JSON.stringify(extra)).digest('hex'),
    '4ac0e00aaeff15142a1378c08087ed1bd93cf9504db602cbadab93b3ef21513b', 'native controls changed');
  const first = { study: 'ENV-0', kind: 'synthetic_host_replay', reference: design.reference_head,
    versions: { node: process.version, ...versions }, ...primary };
  // Compare observations even on other Node versions, but record the real version in the output.
  const comparable = { ...first, versions: { ...first.versions, node: 'v26.15.1' } };
  assert.equal(createHash('sha256').update(JSON.stringify(comparable)).digest('hex'),
    'edb75cf32eecf050adea997076e3f4b89dfaa551816cad44f84416032ead585b', 'original replay changed');
  console.log(JSON.stringify({
    ...first, sha256: Object.fromEntries(paths.map(p => [p, sha(p)])), controls: extra, context,
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
