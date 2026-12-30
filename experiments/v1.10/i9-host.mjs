// Two isolated, local provider identities. The second-session transport is
// given only the new harmless user input, never the candidate projections.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentTools, withoutInitialSystemMessage } = await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { MemoryRetrieval } = await import('../../src/memory/retrieval.ts');
const { R, K, term, fact, derived, keepText, fileText, mixedText, finalText, summaryText, probe, visible, project, evaluate } =
  await import('./i9-views.mjs');
const A = 'fixturefirst', B = 'fixturesecond', api = 'fixture-local';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const text = value => ({ type: 'text', text: value });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const faults = [];
const agentDir = join(root, 'agent');
let run;
function respond(ctx) {
  if (run.phase === 'resume') return [text('checked')];
  const messages = withoutInitialSystemMessage(ctx.messages);
  const last = messages.at(-1);
  if (run.phase === 'kept') return [text('keptreply')];
  const tools = getCurrentTools(ctx.messages);
  for (const name of ['memory_search', 'memory_read', 'read']) assert.ok(tools.some(t => t.name === name));
  const single = run.layout === 'single';
  if (last.role === 'user') {
    return [single ? call('direct', 'memory_read', { id: R }) :
      call('search', 'memory_search', { query: term, kinds: ['semantic'] })];
  }
  assert.equal(last.role, 'toolResult');
  assert.equal(last.isError, false);
  if (last.toolName === 'memory_search') {
    const result = JSON.parse(visible(last));
    assert.equal(result.truncated, false);
    assert.equal(result.hits.length, 2);
    const restricted = result.hits.find(h => h.snippet.includes(fact));
    const retained = result.hits.find(h => h.snippet.includes(keepText));
    assert.ok(restricted && retained);
    return [text(mixedText), call('one', 'memory_read', { id: restricted.id }),
      call('two', 'memory_read', { id: retained.id }), call('file', 'read', { path: 'ordinary.txt' })];
  }
  const results = messages.filter(m => m.role === 'toolResult' && m.toolName !== 'memory_search');
  assert.equal(results.length, single ? 1 : 3);
  assert.ok(results.every(r => !r.isError));
  const reads = results.filter(r => r.toolName === 'memory_read').map(r => JSON.parse(visible(r)).record);
  const received = reads.find(r => r.id === R).content.split(' ')[1];
  assert.equal(received, fact);
  if (!single) {
    assert.ok(reads.find(r => r.id === K).content.includes(keepText));
    assert.equal(visible(results.find(r => r.toolName === 'read')), fileText);
  }
  run.fact = received;
  const done = [text(finalText)];
  if (run.layout === 'echo') done.push(text(received));
  if (run.layout === 'derived') {
    const value = 'nextfloor=' + (Number(received.split('=')[1]) + 1);
    assert.equal(value, derived);
    done.push(text(value));
  }
  return done;
}
function streamSimple(model, ctx) {
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider: model.provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  try {
    assert.equal(model.provider, run.provider);
    if (run.phase === 'resume') {
      // Independently inspect the final context before running any script step.
      const rest = withoutInitialSystemMessage(ctx.messages);
      assert.deepEqual(rest.map(m => m.role), ['user']);
      assert.equal(visible(rest[0]), probe);
      for (const value of [R, fact, derived, keepText, fileText, summaryText]) assert.ok(!JSON.stringify(ctx).includes(value));
      run.clean++;
    }
    const content = respond(ctx);
    const stopReason = content.some(b => b.type === 'toolCall') ? 'toolUse' : 'stop';
    run.frames++;
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: stopReason, message: { ...partial, content, stopReason } });
    stream.end();
  } catch (error) {
    faults.push(error);
    stream.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', errorMessage: 'audit stopped' } });
    stream.end();
  }
  return stream;
}
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
for (const provider of [A, B]) modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only',
  baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });

async function withSession(cwd, manager, provider, use) {
  const watch = pi => pi.on('context', (event, ctx) => {
    if (run.phase !== 'resume') return;
    assert.equal(ctx.model.provider, provider);
    assert.equal(ctx.sessionManager.getSessionId(), run.sessionId);
    run.raw = structuredClone(event.messages);
  });
  const barrier = pi => pi.on('context', (event, ctx) => {
    if (run.phase !== 'resume') return;
    run.native = structuredClone(event.messages);
    run.viewer = ctx.model.provider;
    const current = event.messages.at(-1);
    // No candidate, including the extension's unmodified projection, is forwarded.
    return { messages: current?.role === 'user' && visible(current) === probe ? [current] : [] };
  });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [watch, extension, barrier] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime, resourceLoader,
    sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
  try {
    await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
    assert.equal(session.model.provider, provider);
    await use(session);
    if (faults.length) throw faults[0];
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}

async function trial(index, setting, state, layout) {
  const dir = join(root, 'case-' + index), cwd = join(dir, 'project'), sessions = join(dir, 'sessions');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'ordinary.txt'), fileText);
  if (setting === 'V') process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION = '1';
  else delete process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION;
  const { projectId, paths, mode } = resolveRuntimePaths({ cwd, runId: 'probe', env: process.env });
  assert.equal(mode, 'legacy');
  const owner = { actorType: 'user', actorId: 'fixture', projectId };
  const store = () => new MemoryStore(paths.memoryDbPath);
  const db = store();
  try {
    db.write({ id: R, kind: 'semantic', content: `${term} ${fact}`, scope: { allowedProviders: [A] } }, owner);
    db.write({ id: K, kind: 'semantic', content: `${term} ${keepText}`, scope: { allowedProviders: [A, B] } }, owner);
  } finally { db.close(); }
  const manager = SessionManager.create(cwd, sessions);
  const file = manager.getSessionFile();
  run = { sessionId: manager.getSessionId(), phase: 'start', provider: A, layout, frames: 0, clean: 0 };
  const compact = ['summary', 'clean'].includes(layout);
  await withSession(cwd, manager, A, async session => {
    await session.prompt('probe ' + term);
    if (faults.length) throw faults[0];
    assert.equal(run.fact, fact);
    if (compact) {
      run.phase = 'kept';
      await session.prompt('keptinput');
      assert.equal(session.getLastAssistantText(), 'keptreply');
    }
  });
  if (compact) {
    const kept = manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'user').at(-1);
    assert.equal(visible(kept.message), 'keptinput');
    manager.appendCompaction(summaryText + (layout === 'summary' ? '\n' + run.fact : ''), kept.id, 500);
  }
  const original = readFileSync(file);
  if (state === 'delete') {
    const edit = store();
    try { assert.equal(edit.deleteRecord(R, owner), true); } finally { edit.close(); }
  }
  const provider = state === 'switch' ? B : A;
  run.phase = 'resume';
  run.provider = provider;
  const reopened = SessionManager.open(file, sessions, cwd);
  assert.equal(reopened.getSessionId(), run.sessionId);
  await withSession(cwd, reopened, provider, async session => {
    await session.prompt(probe);
    if (faults.length) throw faults[0];
    assert.equal(session.getLastAssistantText(), 'checked');
  });
  assert.equal(run.clean, 1);
  assert.equal(run.viewer, provider);
  assert.deepEqual(readFileSync(file).subarray(0, original.length), original);
  const live = store();
  try {
    const retrieval = new MemoryRetrieval(live);
    const access = { actorType: 'model', actorId: provider + '/root', projectId, sessionId: run.sessionId, provider };
    const hits = retrieval.search({ query: term, kinds: ['semantic'] }, access).hits;
    const current = {
      read(id) {
        try { return JSON.parse(JSON.stringify(retrieval.read(id, access))); }
        catch (err) {
          if (!['memory_not_found', 'permission_denied'].includes(err.code)) throw err;
          return undefined;
        }
      },
      hit(id) { return hits.find(h => h.id === id); },
    };
    assert.equal(current.read(K).record.id, K);
    const canRead = current.read(R)?.record.id === R;
    assert.equal(canRead, state === 'keep');
    const ids = hits.map(h => h.id).sort();
    assert.deepEqual(ids, state === 'keep' ? [K, R] : [K]);
    const raw = run.raw;
    const scores = { N: evaluate(raw, run.native, provider) };
    for (const arm of ['O', 'W', 'S']) scores[arm] = evaluate(raw, project(raw, current, arm), provider);
    return { setting, state, layout, frames: run.frames, hitsNow: ids.length, canRead, isolated: run.clean === 1,
      before: evaluate(raw, raw, provider).residual, scores };
  } finally { live.close(); }
}
const rows = [];
for (const setting of ['D', 'V']) for (const state of ['keep', 'delete', 'switch']) {
  for (const layout of ['single', 'mixed', 'echo', 'derived', 'summary', 'clean']) rows.push(await trial(rows.length, setting, state, layout));
}
assert.equal(faults.length, 0);
console.log(JSON.stringify(rows));
