// The parent checks the frozen inputs; only restricted scratch children load Pi.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

async function pool() {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.permission.has('child'), false);
  const cwd = process.cwd();
  assert.equal(cwd, process.env.HOME);
  const { sections } = await import('./i1-samples.mjs');
  const { artifacts, boundaries, collisions, reopened } = await import('./i3-controls.mjs');
  const { decide, pooled } = await import('./i3-measure.mjs');
  const { texts, baseline, wire, host } = JSON.parse(readFileSync(0));
  const items = texts.flatMap(text => sections(text));
  const bodies = items.map(i => i.body);
  const queries = [...new Set(items.flatMap(i => i.queries))];
  assert.equal(items.length, 39);
  assert.equal(queries.length, 331);
  const extra = host.idle.extended.tools - host.idle.native.tools;
  const sources = {}, controls = {};
  for (const source of ['M', 'J']) {
    controls[source] = { ...await boundaries(source, cwd), collision: await collisions(source, cwd),
      reopened: reopened(source, cwd) };
    sources[source] = await pooled(source, bodies, queries, cwd, baseline.sources[source], wire.sources[source], extra);
  }
  controls.artifacts = await artifacts(cwd);
  console.log(JSON.stringify({ controls, sources, decision: decide(host, sources) }));
}

function audit() {
  const repo = resolve(import.meta.dirname, '../..');
  const read = path => readFileSync(join(repo, path));
  const sha = data => createHash('sha256').update(data).digest('hex');
  const plan = 'docs/v1.10-env-i3-plan.md';
  const archive = k => `experiments/data/v1.10/${k}.json`;
  const paths = [plan, ...['env0', 'i1', 'i2', 'i2-controls'].map(archive),
    ...['audit_i3', 'i3-host', 'i3-view', 'i3-measure', 'i3-controls'].map(k => `experiments/v1.10/${k}.mjs`)];
  const hashes = Object.fromEntries(paths.map(path => [path, sha(read(path))]));
  assert.equal(hashes[plan], '59f139b0607abd152cfd069282d17ef9b0a5093d4d3113307a22d927e462d565');
  assert.equal(hashes[archive('env0')], 'ea8122bc1587af4e8605b8b14bad3e332bd2f7b8082a2e179264657d5e480197');
  assert.equal(hashes[archive('i2')], '3c8a2f21df41d8adf68ce812e86d8af231f82b334c8ff205be3f02760c4c70ac');
  assert.equal(hashes[archive('i2-controls')], '102ad04ca67978322a46186fdcb836a2ac073e27896a949a5c03e9c25bd513be');
  const [env0, i1, baseline, wire] = paths.slice(1, 5).map(path => JSON.parse(read(path)));
  for (const packet of [env0, i1, baseline, wire]) {
    for (const [path, hash] of Object.entries(packet.hashes ?? packet.sha256)) assert.equal(sha(read(path)), hash, path);
  }
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(JSON.parse(read(`node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
  }
  const reference = baseline.reference;
  const root = mkdtempSync(join(tmpdir(), 'i3-'));
  try {
    const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: root, TMPDIR: root, PI_OFFLINE: '1', LANG: 'C.UTF-8', TZ: 'UTC' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', reference, '--', 'package.json', 'package-lock.json', 'src');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    const texts = Object.entries(i1.sources.M.files).map(([file, meta]) => {
      const text = git('show', `${reference}:${file}`);
      assert.equal(sha(text), meta.sha256);
      return text;
    });
    const absent = [];
    for (let dir = dirname(root); ; dir = dirname(dir)) {
      for (const file of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, file);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        absent.push(path);
      }
      if (dirname(dir) === dir) break;
    }
    const options = ['--no-warnings', '--permission', `--allow-fs-write=${root}`,
      ...[root, import.meta.dirname, join(repo, 'src'), join(repo, 'package.json'), join(repo, 'node_modules'),
        '/usr/bin', '/bin', '/dev/null', ...absent].map(path => '--allow-fs-read=' + path)];
    const child = (args, input) => JSON.parse(execFileSync(process.execPath, [...options, ...args], {
      cwd: root, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], timeout: 90000, input }));
    const host = child(['--allow-child-process', join(import.meta.dirname, 'i3-host.mjs')]);
    assert.equal(host.idle.native.tools, env0.idle.P.bytes.tools);
    const result = child([import.meta.filename, '--pool'], JSON.stringify({ texts, baseline, wire, host }));
    console.log(JSON.stringify({ study: 'ENV-I3', reference, hashes, model_requests: 0, natural_tasks: 0,
      production_change: false, host, ...result }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === '--pool') await pool();
else audit();
