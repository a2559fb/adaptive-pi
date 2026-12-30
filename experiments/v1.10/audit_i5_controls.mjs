// Repeat the five original writer exits in NEW scratch projects. Reopen with
// the real extension. Original user entry IDs are an oracle, not search inputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const json = path => JSON.parse(readFileSync(path));
const digest = value => createHash('sha256').update(value).digest('hex');
function audit() {
  const repo = resolve(import.meta.dirname, '../..');
  const plan = 'docs/v1.10-env-i5-controls.md', prior = 'experiments/data/v1.10/i5.json';
  const sha = path => digest(readFileSync(join(repo, path)));
  const hashes = Object.fromEntries([plan, prior, 'experiments/v1.10/audit_i5_controls.mjs'].map(path => [path, sha(path)]));
  assert.equal(hashes[plan], '06ec1cecae25960d5a2e3ec87e827ce1ea73151e32be1a598022e63444e84f01');
  assert.equal(hashes[prior], '401b2e0ee096428cf7344388f15c93c4aa7710af2f5fe2d57baa2b6c62daca36');
  const base = json(join(repo, prior));
  for (const [path, hash] of Object.entries(base.hashes)) assert.equal(sha(path), hash, path);
  const root = mkdtempSync(join(tmpdir(), 'i5-retry-'));
  try {
    const env = { HOME: root, TMPDIR: root, PI_OFFLINE: '1', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', base.reference, '--', 'src', 'package.json', 'package-lock.json');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
      assert.equal(json(join(repo, `node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
    }
    const allowed = [import.meta.dirname, join(repo, 'package.json'), join(repo, 'src'), join(repo, 'node_modules'),
      '/usr/bin', '/bin', '/dev/null'];
    for (let dir = root; ; dir = dirname(dir)) {
      for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, name);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        allowed.push(path);
      }
      if (dir === dirname(dir)) break;
    }
    const spawn = (cwd, args) => execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
      ...[cwd, ...allowed].map(p => '--allow-fs-read=' + p), '--allow-fs-write=' + cwd, ...args],
    { cwd, env: { ...env, HOME: cwd, TMPDIR: cwd }, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'inherit'] });
    const worlds = [];
    for (const row of base.stops.filter(r => r.prefix === 'seeded' && r.mode === 'indexed')) {
      for (const sequence of ['A', 'B', 'BA']) {
        const cwd = join(root, 'case-' + worlds.length);
        mkdirSync(cwd);
        spawn(cwd, [join(import.meta.dirname, 'i5-stop.mjs'), row.mode, row.prefix, row.stop]);
        assert.equal(json(join(cwd, 'boundary.json')).at(-1), row.stop);
        worlds.push({ stop: row.stop, sequence });
      }
    }
    const rows = JSON.parse(spawn(root, [import.meta.filename, '--resume', JSON.stringify(worlds)]));
    assert.equal(rows.length, 15);
    for (const r of rows) {
      const original = base.stops.find(v => v.mode === 'indexed' && v.prefix === 'seeded' && v.stop === r.stop);
      assert.equal(r.before, Number(original.user));
      assert.equal(original.journal, true);
    }
    const uniqueLater = rows.filter(r => r.same_record && r.candidates === 1 && r.recent === 1).length;
    console.log(JSON.stringify({ study: 'ENV-I5-controls', hashes, reference: base.reference, model_requests: 0,
      rows, unique_later_only: uniqueLater }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function resume(worlds) {
  assert.equal(process.permission?.has('net'), false);
  const root = process.cwd();
  assert.equal(root, process.env.HOME);
  assert.equal(root, process.env.TMPDIR);
  assert.equal(process.env.PI_OFFLINE, '1');
  process.env.ADAPTIVE_PI_JOURNAL_MODE = 'indexed';
  const { DatabaseSync } = await import('node:sqlite');
  const { SessionJournalStore } = await import('../../src/memory/journal.ts');
  const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const { default: extension } = await import('../../src/extension.ts');
  const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
  const provider = 'envfixture', api = 'envfixture-script';
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
  let frames = 0;
  function streamSimple(model) {
    assert.equal(model.provider, provider);
    const stream = createAssistantMessageEventStream();
    const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
    frames++;
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message: { ...partial, content: [{ type: 'text', text: 'complete' }] } });
    stream.end();
    return stream;
  }
  const agentDir = join(root, 'reader');
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
    models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
  const words = { A: 'opalharbor', B: 'sageforest' };
  const value = e => typeof e.message.content === 'string' ? e.message.content : e.message.content.map(c => c.text).join('');
  const users = manager => manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'user');
  const reports = [];
  for (const [i, { stop, sequence }] of worlds.entries()) {
    assert.ok(['A', 'B', 'BA'].includes(sequence));
    const test = join(root, `case-${i}`), cwd = join(test, 'project'), dir = join(test, 'sessions');
    const { file, projectId, session: sessionId } = json(join(test, 'locator.json'));
    assert.equal(dirname(file), dir);
    assert.equal(resolveRuntimePaths({ cwd, runId: 'verify', env: process.env }).projectId, projectId);
    const access = { actorType: 'model', actorId: 'envfixture/root', provider, projectId, sessionId };
    const journal = oldId => {
      const db = new DatabaseSync(join(cwd, '.adaptive-pi', 'memory.sqlite'), { readOnly: true });
      try {
        const store = new SessionJournalStore(db);
        const rows = store.listAuthorizedEntries(access).filter(r => r.sessionId === sessionId && r.sourceActor === 'user' &&
          r.searchableText === words.A);
        assert.equal(rows.length, 1);
        let old_readable = false;
        if (oldId && rows[0].id === oldId) {
          const r = store.readAsMemory('journal:' + oldId, access).record;
          old_readable = r.scope.sessionId === sessionId && r.content === words.A;
        }
        return { row: rows[0], old_readable };
      } finally { db.close(); }
    };
    const manager = SessionManager.open(file, dir, cwd);
    assert.equal(manager.getSessionId(), sessionId);
    const prefix = structuredClone(manager.getBranch());
    const existing = users(manager);
    const ids = new Set(existing.map(e => e.id));
    const original = journal().row;
    const faults = [];
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
      sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
    try {
      await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
      for (const c of sequence) {
        await session.prompt(words[c]);
        if (faults.length) throw faults[0];
        assert.equal(session.getLastAssistantText(), 'complete');
      }
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    const later = SessionManager.open(file, dir, cwd);
    assert.equal(later.getSessionId(), sessionId);
    assert.deepEqual(later.getBranch().slice(0, prefix.length), prefix);
    const all = users(later);
    assert.deepEqual(all.filter(e => !ids.has(e.id)).map(value), [...sequence].map(c => words[c]));
    const hits = all.filter(e => digest(value(e)).slice(0, 32) === original.contentHash);
    assert.deepEqual(hits, all.filter(e => value(e) === words.A));
    const { row, old_readable } = journal(original.id);
    reports.push({ stop, sequence, before: existing.filter(e => value(e) === words.A).length,
      candidates: hits.length, recent: hits.filter(e => !ids.has(e.id)).length,
      same_record: isDeepStrictEqual(original, row), old_readable });
  }
  assert.equal(frames, 20);
  console.log(JSON.stringify(reports));
}
if (process.argv[2] === '--resume') await resume(JSON.parse(process.argv[3]));
else audit();
