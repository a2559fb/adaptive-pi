// Only the offline child imports Pi. Temporary source and root session files
// are independently read by Python and then removed with the temporary HOME.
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
  const priorPath = 'experiments/data/v1.10/i7.json';
  const hashes = {
    'docs/v1.10-env-i8-plan.md': 'c565725a098f751e61850a7d241dc6847a32a35add116dd89761ef992bf73040',
    [priorPath]: '062dc791a09d26e87e6996133586e7e148060c7d375a7007f642698de0279feb',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js': 'a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f',
    'node_modules/@earendil-works/pi-coding-agent/dist/extensions/tool-search/tool.js': '81d017e039487aacfd367f26a05b116fbebd3323b6e8216f211750bd78e179cb',
    'node_modules/@earendil-works/pi-coding-agent/dist/extensions/tool-search/index.js': '1b989bcfd70485fc71535c33b3c1d02e12ec7450589e5b9da3fccbdf7f8451d7',
    'experiments/v1.10/env0-probes.mjs': '8d4c5087f493f8137c001b88b5a987dd62d7a644f7ab48d4e1b2139fb7324c66',
    'experiments/v1.10/i2-messages.mjs': 'e52c928f92aabba3ff26fb59b40fafb20f1ea4327a7cd10467ba5fd1eb326d34',
  };
  const prior = read(priorPath);
  for (const [path, value] of Object.entries({ ...hashes, ...prior.hashes })) assert.equal(sha(path), value, path);
  for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    assert.equal(read(`node_modules/@earendil-works/${pkg}/package.json`).version, '1.10.0');
  }
  for (const name of ['audit_i8.mjs', 'i8-host.mjs', 'i8-tools.mjs', 'i8-program.mjs', 'i8_verify.py']) {
    const path = 'experiments/v1.10/' + name;
    hashes[path] = sha(path);
  }
  return { hashes, reference: prior.reference };
}
const fixed = provenance();
const root = mkdtempSync(join(tmpdir(), 'i8-'));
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
    ...allowed.map(p => '--allow-fs-read=' + p), join(import.meta.dirname, 'i8-host.mjs')], options);
  const checked = execFileSync('/usr/bin/python3', ['-B', '-I', join(import.meta.dirname, 'i8_verify.py'), '--files'],
    { ...options, input });
  assert.equal(checked.trim(), 'OK');
  const data = JSON.parse(input);
  assert.equal(data.rows.length, 29);
  assert.deepEqual(provenance(), fixed);
  console.log(JSON.stringify({ study: 'ENV-I8', ...fixed, model_requests: 0, production_change: false, natural_tasks: 0,
    verified_files: true, ...data }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
