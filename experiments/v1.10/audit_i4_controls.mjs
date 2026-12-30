// Instrument only the public extension lifecycle; re-run the capture adapter in
// separate in-memory stores after the real entries exist. No journal edits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function launch() {
  const repo = resolve(import.meta.dirname, '../..');
  const read = path => readFileSync(join(repo, path));
  const sha = path => createHash('sha256').update(read(path)).digest('hex');
  const plan = 'docs/v1.10-env-i4-controls.md', prior = 'experiments/data/v1.10/i4.json';
  const hashes = Object.fromEntries([plan, prior, 'experiments/v1.10/audit_i4_controls.mjs'].map(path => [path, sha(path)]));
  assert.equal(hashes[plan], '65b7353a1954aa325a6761a4c8c19b111efc9ebe31791878772803592b64a80f');
  assert.equal(hashes[prior], '9f3ba9ec13662519d69a1d98ad433cab534dff717c0bfa2e79035ca17de7f871');
  const previous = JSON.parse(read(prior));
  for (const [path, hash] of Object.entries(previous.hashes)) assert.equal(sha(path), hash);
  const root = mkdtempSync(join(tmpdir(), 'i4-controls-'));
  try {
    const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: root, TMPDIR: root, PI_OFFLINE: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', previous.reference, '--', 'src', 'package.json', 'package-lock.json');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
      assert.equal(JSON.parse(read(`node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
    }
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
    const rows = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
      ...allowed.map(p => '--allow-fs-read=' + p), '--allow-fs-write=' + root, import.meta.filename, '--local'],
    { cwd: root, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'inherit'] }));
    console.log(JSON.stringify({ study: 'ENV-I4-controls', hashes, reference: previous.reference, model_requests: 0, rows }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function local() {
  const root = process.cwd();
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.env.HOME, root);
  assert.equal(process.env.TMPDIR, root);
  assert.equal(process.env.PI_OFFLINE, '1');
  const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const { default: extension } = await import('../../src/extension.ts');
  const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
  const { MemoryStore } = await import('../../src/memory/store.ts');
  const { SessionJournalStore } = await import('../../src/memory/journal.ts');
  const { SessionJournalCapture } = await import('../../src/adapters/session-journal.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { prompts, material } = await import('./i4-samples.mjs');
  const provider = 'envfixture', api = 'envfixture-script';
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
  let frames = 0, events;
  function streamSimple(model) {
    assert.equal(model.provider, provider);
    frames++;
    const stream = createAssistantMessageEventStream();
    const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message: { ...partial, content: [{ type: 'text', text: 'complete' }] } });
    stream.end();
    return stream;
  }
  const agentDir = join(root, 'agent');
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
    models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
  function observe(pi) {
    const snapshot = (stage, ctx) => {
      assert.ok(!events[stage]);
      events[stage] = new Set(ctx.sessionManager.getBranch().filter(e => e.type === 'message').map(e => e.id));
    };
    pi.on('before_agent_start', (_, ctx) => snapshot('before', ctx));
    pi.on('message_end', (e, ctx) => {
      if (['user', 'assistant'].includes(e.message.role)) snapshot(e.message.role + '_end', ctx);
    });
    pi.on('turn_end', (_, ctx) => snapshot('turn_end', ctx));
  }
  const textOf = entry => typeof entry.message.content === 'string' ? entry.message.content :
    entry.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const rows = [];
  for (const mode of ['refs', 'indexed']) for (const reopen of [false, true]) for (const repeat of [false, true]) {
    process.env.ADAPTIVE_PI_JOURNAL_MODE = mode;
    const cwd = join(root, 'project-' + rows.length), dir = join(root, 'sessions', String(rows.length));
    mkdirSync(cwd);
    execFileSync('git', ['init', '-q'], { cwd });
    let manager = SessionManager.create(cwd, dir);
    const sessionId = manager.getSessionId();
    const messages = repeat ? prompts(false) : [0, 1, 2, 3].map(v => material(17, v, 24));
    const pairs = [], faults = [], timing = {};
    for (const batch of reopen ? messages.map(m => [m]) : [messages]) {
      assert.equal(manager.getSessionId(), sessionId);
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
      const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
        noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, observe] });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
        sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
      try {
        await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
        for (const prompt of batch) {
          const before = new Set(manager.getBranch().map(e => e.id));
          events = {};
          await session.prompt(prompt);
          if (faults.length) throw faults[0];
          const added = manager.getBranch().filter(e => e.type === 'message' && !before.has(e.id));
          const pair = {};
          for (const role of ['user', 'assistant']) {
            const matches = added.filter(e => e.message.role === role);
            assert.equal(matches.length, 1);
            pair[role] = matches[0];
            assert.equal(textOf(matches[0]), role === 'user' ? prompt : 'complete');
          }
          for (const k of ['before', 'user_end', 'assistant_end', 'turn_end']) {
            const count = timing[k] ??= { user: 0, assistant: 0 };
            for (const role of ['user', 'assistant']) count[role] += Number(events[k].has(pair[role].id));
          }
          pairs.push(pair);
        }
      } finally {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        session.dispose();
      }
      manager = SessionManager.open(manager.getSessionFile(), dir, cwd);
    }
    assert.equal(manager.getSessionId(), sessionId);
    const { projectId } = resolveRuntimePaths({ cwd, runId: 'verify', env: process.env });
    const live = new DatabaseSync(join(cwd, '.adaptive-pi', 'memory.sqlite'), { readOnly: true });
    const users = store => store.listAuthorizedEntries({ actorType: 'model', provider, projectId })
      .filter(x => x.sessionId === sessionId && x.sourceActor === 'user');
    const project = entries => entries.map(e => [e.contentHash, e.messageRef, e.contentRef]).sort();
    let original;
    try { original = project(users(new SessionJournalStore(live))); } finally { live.close(); }
    function playback(explicit) {
      const store = new MemoryStore(':memory:');
      try {
        let capture, exact = 0;
        const resolved = new Set();
        const context = { projectId, sessionId };
        for (const { user, assistant } of pairs) {
          if (reopen || !capture) capture = new SessionJournalCapture(store.journal, mode);
          const row = capture.captureUserPrompt(context, textOf(user), explicit ? user.id : undefined);
          capture.captureAssistantMessage(context, assistant.message.content);
          const entry = manager.getEntry(row.messageRef);
          if (entry?.type === 'message' && entry.message.role === 'user' && textOf(entry) === textOf(user)) {
            resolved.add(entry.id);
            if (entry.id === user.id) exact++;
          }
        }
        const records = users(store.journal);
        if (!explicit) assert.deepEqual(project(records), original);
        const count = key => new Set(records.map(r => r[key])).size;
        return { journal_ids: count('id'), message_refs: count('messageRef'), content_refs: count('contentRef'),
          distinct_resolved: resolved.size, exact };
      } finally { store.close(); }
    }
    rows.push({ mode, reopen, repeat, turns: pairs.length, timing, default: playback(false), explicit: playback(true) });
  }
  assert.equal(frames, 32);
  console.log(JSON.stringify(rows));
}
if (process.argv[2] === '--local') await local();
else launch();
