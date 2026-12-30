// Only restricted children import Pi. Stopping an isolated writer is separate
// from reopening its fixture with the SDK and independently parsing it in Python.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const cases = [];
for (const mode of ['off', 'indexed']) for (const prefix of ['fresh', 'seeded']) {
  for (const stop of ['before', 'user_end', 'stream', 'abort', 'complete']) cases.push({ mode, prefix, stop });
}
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const json = path => JSON.parse(readFileSync(path));

async function recover() {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.permission.has('child'), false);
  const root = process.cwd();
  assert.equal(process.env.HOME, root);
  const { DatabaseSync } = await import('node:sqlite');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const { SessionJournalStore } = await import('../../src/memory/journal.ts');
  const { treeMatrix, guardControls } = await import('./i5-tree.mjs');
  const text = m => typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const marker = 'opalharbor';
  const stops = [];
  for (const [i, { mode, prefix, stop }] of cases.entries()) {
    const test = join(root, `case-${i}`);
    const { session, file, projectId } = json(join(test, 'locator.json'));
    const dir = join(test, 'sessions');
    assert.equal(dirname(file), dir);
    const cwd = join(test, 'project');
    const session_file = existsSync(file);
    let user = false, projected_user = false, reply = 'absent';
    if (session_file) {
      const checksum = sha(file);
      const reopened = SessionManager.open(file, dir, cwd);
      assert.equal(reopened.getSessionId(), session);
      assert.equal(sha(file), checksum);
      const entries = reopened.getBranch().filter(e => e.type === 'message' && ['user', 'assistant'].includes(e.message.role));
      if (prefix === 'seeded') assert.deepEqual(entries.slice(0, 2).map(e => text(e.message)), ['opening', 'ready']);
      const pending = entries.slice(prefix === 'seeded' ? 2 : 0);
      assert.ok(pending.length <= 2);
      user = pending[0]?.message.role === 'user' && text(pending[0].message) === marker;
      projected_user = reopened.buildSessionProjection().messages.some(m => m.role === 'user' && text(m) === marker);
      if (pending.length === 2) {
        assert.equal(pending[1].message.role, 'assistant');
        reply = pending[1].message.stopReason;
        if (reply === 'stop') assert.equal(text(pending[1].message), 'complete');
      }
    } else assert.equal(prefix, 'fresh');
    const path = join(cwd, '.adaptive-pi', 'memory.sqlite');
    let journal = false;
    if (existsSync(path)) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const store = new SessionJournalStore(db);
        const access = { actorType: 'model', actorId: 'envfixture/root', provider: 'envfixture', projectId, sessionId: 'later' };
        const hits = store.search({ scope: { sessionId: session }, query: marker }, access).filter(h => h.source.type === 'user');
        assert.ok(hits.length <= 1);
        if (hits.length) {
          const { record } = store.readAsMemory(hits[0].id, access);
          assert.equal(record.scope.sessionId, session);
          assert.equal(record.content, marker);
          journal = true;
        }
      } finally { db.close(); }
    }
    if (stop === 'complete') assert.ok(user && projected_user && reply === 'stop' && journal === (mode === 'indexed'));
    if (mode === 'off') assert.equal(journal, false);
    stops.push({ mode, prefix, stop, session_file, user, projected_user, reply, journal });
  }
  console.log(JSON.stringify({ tree: treeMatrix(root), controls: guardControls(root), stops }));
}

function audit() {
  const repo = resolve(import.meta.dirname, '../..');
  const plan = 'docs/v1.10-env-i5-plan.md';
  const primary = 'experiments/data/v1.10/i4.json', control = 'experiments/data/v1.10/i4-controls.json';
  const sdk = 'node_modules/@earendil-works/pi-coding-agent/dist/core/';
  const paths = [plan, primary, control, sdk + 'session-manager.js', sdk + 'agent-session.js',
    ...['audit_i5.mjs', 'i5-tree.mjs', 'i5-stop.mjs', 'i5_verify.py'].map(n => 'experiments/v1.10/' + n)];
  const hashes = Object.fromEntries(paths.map(p => [p, sha(join(repo, p))]));
  assert.equal(hashes[plan], 'b58e57dea1489f554bc146a639df5058f48a5d28b4caa9886ab3de3936c3b621');
  assert.equal(hashes[primary], '9f3ba9ec13662519d69a1d98ad433cab534dff717c0bfa2e79035ca17de7f871');
  assert.equal(hashes[control], '954d6ac582a034f0d33a73992d3d6f717da7544e6b6249f22dcbd060714714a2');
  assert.equal(hashes[sdk + 'session-manager.js'], 'df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8');
  assert.equal(hashes[sdk + 'agent-session.js'], 'a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f');
  const { reference } = json(join(repo, primary));
  const root = mkdtempSync(join(tmpdir(), 'i5-'));
  try {
    const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', reference, '--', 'src', 'package.json', 'package-lock.json');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
      assert.equal(json(join(repo, `node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
    }
    const shared = [import.meta.dirname, join(repo, 'package.json'), join(repo, 'src'), join(repo, 'node_modules'),
      '/usr/bin', '/bin', '/dev/null'];
    for (let dir = root; ; dir = dirname(dir)) {
      for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, name);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        shared.push(path);
      }
      if (dir === dirname(dir)) break;
    }
    const child = (cwd, args) => execFileSync(process.execPath, ['--no-warnings', '--permission', `--allow-fs-write=${cwd}`,
      ...[cwd, ...shared].map(p => '--allow-fs-read=' + p), ...args], { cwd, timeout: 30000, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...env, HOME: cwd, TMPDIR: cwd }, encoding: 'utf8' });
    for (const [i, { mode, prefix, stop }] of cases.entries()) {
      const dir = join(root, `case-${i}`);
      mkdirSync(dir);
      child(dir, ['--allow-child-process', join(import.meta.dirname, 'i5-stop.mjs'), mode, prefix, stop]);
      const steps = ['before', 'user_end', 'stream'];
      const expected = steps.includes(stop) ? steps.slice(0, steps.indexOf(stop) + 1) : [...steps, stop];
      assert.deepEqual(json(join(dir, 'boundary.json')), expected);
    }
    const parsed = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, 'i5_verify.py'), '--scratch'],
      { cwd: root, env, encoding: 'utf8', timeout: 15000 }));
    const result = JSON.parse(child(root, [import.meta.filename, '--recover']));
    assert.deepEqual(result.stops.map(({ projected_user, ...row }) => row), parsed);
    console.log(JSON.stringify({ study: 'ENV-I5', reference, hashes, model_requests: 0, production_change: false,
      natural_tasks: 0, independent_file_check: true, ...result }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[2] === '--recover') await recover();
else audit();
