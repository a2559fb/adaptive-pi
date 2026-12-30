// Synthetic session writers and readers run in the same offline, restricted
// host. A second implementation checks storage before the fixture is destroyed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const read = path => JSON.parse(readFileSync(join(repo, path)));
const sha = path => createHash('sha256').update(readFileSync(join(repo, path))).digest('hex');
function provenance() {
  const priorPath = 'experiments/data/v1.10/i8.json';
  const core = 'node_modules/@earendil-works/pi-coding-agent/dist/core/';
  const api = 'node_modules/@earendil-works/pi-ai/dist/api/';
  const hashes = {
    'docs/v1.10-env-i9-plan.md': 'b7f98e3f00d23b7f8a8788081f7decf313865c8974790671aa350ee3c9fbe92a',
    [priorPath]: '15f992de299b2bc07cdbe6c75902d42d5107620b0e2a9bd5d16d83eb94cc38f3',
    [core + 'messages.js']: '47736f10fc5853e140a065b7acef7a9e59d85818b82678150b9a921f9ca0308b',
    [core + 'extensions/runner.js']: '814277a2f35bb22bb950a5b73a61958936f790a2d6c2ad51cf94b6f73252649b',
    [api + 'transform-messages.js']: '5654d81fdacdf3f3e9ca9eb89c4dfa71b742b852163ecd49ba38307f876db63e',
    [api + 'openai-completions.js']: '528d9347477e0362545abf35a84a59bb8f5e74d3627011564f77b67f28c12a1c',
    [api + 'openai-responses-shared.js']: 'b3a84cba157b7284d56ecf1b32d5204076d93e41668a7f05a747d069bbff9e43',
  };
  const prior = read(priorPath);
  for (const [path, value] of Object.entries({ ...hashes, ...prior.hashes })) assert.equal(sha(path), value, path);
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(read(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  for (const name of ['audit_i9.mjs', 'i9-host.mjs', 'i9-views.mjs', 'i9_verify.py']) {
    const path = 'experiments/v1.10/' + name;
    hashes[path] = sha(path);
  }
  return { hashes, reference: prior.reference };
}
const fixed = provenance();
const root = mkdtempSync(join(tmpdir(), 'i9-'));
try {
  const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('diff', '--quiet', fixed.reference, '--', 'src', 'package.json', 'package-lock.json');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
  const allowed = [root, import.meta.dirname, join(repo, 'src'), join(repo, 'package.json'), join(repo, 'node_modules'),
    '/usr/bin', '/bin', '/dev/null'];
  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
      const path = join(dir, name);
      assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
      allowed.push(path);
    }
    if (dir === dirname(dir)) break;
  }
  const options = { cwd: root, env, encoding: 'utf8', timeout: 60000, stdio: ['pipe', 'pipe', 'inherit'] };
  const input = execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process', '--allow-fs-write=' + root,
    ...allowed.map(p => '--allow-fs-read=' + p), join(import.meta.dirname, 'i9-host.mjs')], options);
  const checked = execFileSync('/usr/bin/python3', ['-B', '-I', join(import.meta.dirname, 'i9_verify.py'), '--files'],
    { ...options, input });
  assert.equal(checked.trim(), 'OK');
  const rows = JSON.parse(input);
  assert.equal(rows.length, 36);
  // Deduplicate identical score objects, not trials. Each row retains its own
  // setting, lifecycle transition, layout, and all four profile references.
  const table = new Map();
  const profiles = [];
  for (const row of rows) {
    for (const [name, score] of Object.entries(row.scores)) {
      const key = JSON.stringify(score);
      if (!table.has(key)) {
        table.set(key, profiles.length);
        profiles.push(score);
      }
      row.scores[name] = table.get(key);
    }
  }
  assert.deepEqual(provenance(), fixed);
  console.log(JSON.stringify({ study: 'ENV-I9', ...fixed, model_requests: 0, production_change: false,
    natural_tasks: 0, verified_files: true, rows, profiles }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
