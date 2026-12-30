// Internal: only the local authorized router and stream inspector see history.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { MemoryRetrieval } = await import('../../src/memory/retrieval.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { R, K, term } = await import('./i9-views.mjs');
const { conversation, label, projectViews, providers, schedule, tail } = await import('./i10-views.mjs');
const agentDir = join(root, 'observer');
const api = 'fixture-local', cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
let run, phase, providerCalls = 0;
const active = () => run[phase];
const getSelection = m => (m.id === 'virtual' ? 'V' : '') + label(m.provider);
const identity = model => {
  assert.equal(model.id, 'root');
  assert.equal(model.api, api);
  return label(model.provider);
};
const copy = messages => structuredClone(conversation(messages));
for (const provider of Object.values(providers)) {
  modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid',
    streamSimple() { providerCalls++; throw new Error('provider forbidden'); },
    models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
  modelRuntime.registerVirtualModel({ provider, name: 'virtual', id: 'virtual', contextWindow: 256000, maxTokens: 8192,
    route(request) {
      const state = active();
      state.order.push('route');
      assert.equal(request.reason, phase === 'ordinary' ? 'user' : 'direct');
      assert.equal(getSelection(request.model), run.route.selection);
      state.reason = request.reason;
      state.router = copy(request.messages);
      state.previousReply = identity(request.previous.model);
      return { model: modelRuntime.getPhysicalModel(providers[run.route[phase]], 'root'), thinkingLevel: 'off' };
    } });
}
function assistant(provider, text) {
  return { role: 'assistant', api, provider, model: 'root', timestamp: Date.now(), content: [{ type: 'text', text }],
    stopReason: 'stop', usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
}
function readViews() {
  const { projectId, paths } = resolveRuntimePaths({ cwd: run.cwd, runId: 'probe', env: process.env });
  const db = new MemoryStore(paths.memoryDbPath);
  try {
    const retrieval = new MemoryRetrieval(db), current = {}, witness = {};
    for (const [key, provider] of Object.entries(providers)) {
      const access = { actorType: 'model', actorId: provider + '/root', provider, projectId, sessionId: run.id };
      const hits = retrieval.search({ query: term, kinds: ['semantic'] }, access).hits;
      const records = new Map();
      for (const id of [K, R]) {
        try { records.set(id, JSON.parse(JSON.stringify(retrieval.read(id, access)))); }
        catch (error) {
          assert.equal(id, R);
          assert.equal(error.code, run.seed.state === 'delete' ? 'memory_not_found' : 'permission_denied');
        }
      }
      assert.ok(records.get(K)?.record.id === K);
      assert.equal(records.has(R), key === 'A' && run.seed.state === 'keep');
      assert.deepEqual([...records.keys()].sort(), hits.map(h => h.id).sort());
      current[key] = { read: id => records.get(id), hit: id => hits.find(h => h.id === id) };
      witness[key] = { records: [...records.values()], hits };
    }
    active().access = witness;
    return current;
  } finally { db.close(); }
}
function capture(ctx) {
  assert.equal(ctx.sessionManager.getSessionId(), run.id);
  assert.equal(ctx.cwd, run.cwd);
  const state = active();
  state.selection = getSelection(ctx.model);
  assert.equal(state.selection, run.route.selection);
  const prior = ctx.sessionManager.getBranch().findLast(e => e.type === 'message' && e.message.role === 'assistant');
  state.last = label(prior.message.provider);
  return state;
}
const before = pi => pi.on('context', (e, ctx) => {
  const state = capture(ctx);
  state.order.push('context');
  state.raw = structuredClone(e.messages);
});
const after = pi => {
  pi.on('context', (e, ctx) => {
    const state = capture(ctx);
    state.order.push('filtered');
    state.native = structuredClone(e.messages);
  });
  pi.on('session_before_compact', (e, ctx) => {
    const state = capture(ctx);
    state.order.push('prepare');
    const p = e.preparation;
    assert.equal(e.reason, 'manual');
    assert.ok(!p.isSplitTurn && !p.turnPrefixMessages.length && p.settings.keepRecentTokens === 20000);
    state.raw = structuredClone(p.messagesToSummarize);
    state.native = state.raw;
    state.previous = p.previousSummary;
    state.cut = p.firstKeptEntryId;
  });
};
const halt = 'sealed at the local summary boundary';
// Replace the host boundary, not the provider. There is no downstream model,
// persona, network transport or payload callback in this study.
function inspect(model, context) {
  const state = active();
  state.order.push('stream');
  state.actual = identity(model);
  assert.equal(state.actual, run.route[phase]);
  if (state.router) assert.equal(state.previousReply, state.last);
  state.stream = copy(context.messages);
  run.result[phase] = projectViews(phase, state, readViews());
  if (phase === 'compact') throw new Error(halt);
  const stream = createAssistantMessageEventStream();
  const message = assistant(model.provider, 'acknowledged');
  stream.push({ type: 'start', partial: { ...message, content: [] } });
  stream.push({ type: 'done', reason: 'stop', message });
  stream.end();
  return stream;
}
async function trial(index, seed, route, source, original) {
  const sessions = join(root, 'copy-' + index), cwd = join(root, 'case-' + seed.index, 'project');
  mkdirSync(sessions);
  const file = join(sessions, basename(source));
  writeFileSync(file, original, { flag: 'wx' });
  const writer = SessionManager.open(file, sessions, cwd);
  for (let i = 0; i < 6; i++) {
    writer.appendMessage({ role: 'user', content: [{ type: 'text', text: 'pad '.repeat(4096) }], timestamp: Date.now() });
    writer.appendMessage(assistant(providers.A, 'ok'));
  }
  const manager = SessionManager.open(file, sessions, cwd);
  const result = { seed: seed.index, selection: route.selection };
  run = { seed, route, id: manager.getSessionId(), cwd, ordinary: { order: [] }, compact: { order: [] }, result };
  phase = 'ordinary';
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [before, extension, after] });
  await resourceLoader.reload();
  const virtual = route.selection.length === 2;
  const model = modelRuntime.getModel(providers[route.selection.at(-1)], virtual ? 'virtual' : 'root');
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: manager, model });
  session.agent.streamFunction = inspect;
  const errors = [];
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(e.error) });
    assert.equal(getSelection(session.model), route.selection);
    if (virtual) assert.equal(identity(session.routedModel.model), 'A');
    await session.prompt(tail);
    assert.equal(session.getLastAssistantText(), 'acknowledged');
    if (virtual) assert.equal(identity(session.routedModel.model), route.ordinary);
    phase = 'compact';
    const checkpoint = readFileSync(file);
    await assert.rejects(session.compact(), err => err.message === halt);
    assert.ok(readFileSync(file).equals(checkpoint));
    assert.equal(errors.length, 0);
    assert.equal(providerCalls, 0);
    assert.deepEqual(run.ordinary.order, [...(virtual ? ['route'] : []), 'context', 'filtered', 'stream']);
    assert.deepEqual(run.compact.order, ['prepare', ...(virtual ? ['route'] : []), 'stream']);
    assert.deepEqual(run.ordinary.access, run.compact.access);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  const bytes = readFileSync(file);
  assert.ok(bytes.subarray(0, original.length).equals(original));
  // Only the explicitly retained, private audit can keep these synthetic traces.
  // No runtime options, credentials, whole environment or provider objects.
  const trace = { ...result, route, ordinary: run.ordinary, compact: run.compact, session: bytes.toString('utf8') };
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(trace)), { flag: 'wx' });
  return result;
}
const rows = [];
mkdirSync(join(root, 'checks'));
for (const setting of ['D', 'V']) {
  if (setting === 'V') process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION = '1';
  else delete process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION;
  for (const offset of [0, 1, 3, 4, 5, 7]) {
    const index = (setting === 'D' ? 0 : 18) + offset;
    const dir = join(root, 'case-' + index, 'sessions');
    const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const file = join(dir, files[0]), bytes = readFileSync(file);
    for (const route of schedule()) rows.push(await trial(rows.length, { index, state: offset === 7 ? 'delete' : 'keep' }, route, file, bytes));
    assert.ok(readFileSync(file).equals(bytes));
  }
}
console.log(JSON.stringify({ rows, providerCalls }));
