// Inside the authorized synthetic worktree only. No prompts or completions.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  convertToLlm, serializeConversation } = await import('@earendil-works/pi-coding-agent');
const { default: extension } = await import('../../src/extension.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { MemoryRetrieval } = await import('../../src/memory/retrieval.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { R, K, fact, derived, keepText, fileText } = await import('./i9-views.mjs');
const agentDir = join(root, 'compaction-agent');
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const api = 'fixture-local';
let streams = 0;
for (const provider of ['fixturefirst', 'fixturesecond']) {
  modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid',
    streamSimple() { streams++; throw new Error('unexpected summarization'); },
    models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
}
function part(messages) {
  // Identify the channel on its separately serialized contribution. Then verify
  // all markers in the actual combined serialization, not in the branch log.
  const conversation = serializeConversation(convertToLlm(messages));
  const sources = new Set();
  for (const m of messages) {
    const text = serializeConversation(convertToLlm([m]));
    if (m.role === 'assistant') {
      if (text.includes(R)) sources.add('argument');
      if (text.includes(fact)) sources.add('echo');
      if (text.includes(derived)) sources.add('derived');
    } else if (m.role === 'toolResult' && text.includes(fact)) {
      sources.add(m.toolName === 'memory_search' ? 'hit' : 'read');
    }
  }
  assert.equal(conversation.includes(R), sources.has('argument') || sources.has('hit') || sources.has('read'));
  assert.equal(conversation.includes(fact), ['read', 'hit', 'echo'].some(x => sources.has(x)));
  assert.equal(conversation.includes(derived), sources.has('derived'));
  return { count: messages.length, sources: [...sources].sort(), public: conversation.includes(keepText), file: conversation.includes(fileText) };
}
function authorize(cwd, sessionId, provider, state) {
  const { projectId, paths } = resolveRuntimePaths({ cwd, runId: 'probe', env: process.env });
  const db = new MemoryStore(paths.memoryDbPath);
  try {
    const retrieval = new MemoryRetrieval(db);
    const read = id => retrieval.read(id, { actorType: 'model', actorId: provider + '/root', projectId, sessionId, provider });
    assert.equal(read(K).record.id, K);
    if (state === 'keep') assert.equal(read(R).record.id, R);
    else assert.throws(() => read(R), { code: state === 'delete' ? 'memory_not_found' : 'permission_denied' });
  } finally { db.close(); }
}
async function attempt(file, cwd, provider, state) {
  const bytes = readFileSync(file);
  const manager = SessionManager.open(file, join(cwd, '..', 'sessions'), cwd);
  const id = manager.getSessionId();
  authorize(cwd, id, provider, state);
  let contexts = 0, events = 0, intercepted;
  const errors = [];
  const cancel = pi => {
    pi.on('context', () => { contexts++; });
    pi.on('session_before_compact', (event, ctx) => {
      events++;
      intercepted = { preparation: event.preparation, reason: event.reason, provider: ctx.model?.provider };
      return { cancel: true };
    });
  };
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const model = modelRuntime.getModel(provider, 'root');
  assert.equal(settingsManager.getCompactionKeepRecentTokens(model), 20000);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, cancel] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime, resourceLoader,
    sessionManager: manager, model });
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(e.error) });
    assert.equal(session.model.provider, provider);
    assert.equal(session.extensionRunner.hasHandlers('session_before_compact'), true);
    // Either SDK preparation declines a too-short transcript, or the first
    // hook vetoes it before routing, auth resolution and summary generation.
    await assert.rejects(session.compact(), err => err.message === (events
      ? 'Compaction cancelled' : 'Nothing to compact (session too small)'));
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  assert.equal(streams, 0);
  assert.equal(errors.length, 0);
  assert.ok(readFileSync(file).equals(bytes));
  authorize(cwd, id, provider, state);
  if (!events) return { contexts, events };
  assert.equal(events, 1);
  assert.equal(intercepted.reason, 'manual');
  assert.equal(intercepted.provider, provider);
  const p = intercepted.preparation;
  const branch = manager.getBranch();
  // Send an ordinal (not the ID) to the independent, local file verifier.
  const cut = branch.findIndex(e => e.id === p.firstKeptEntryId);
  assert.ok(cut >= 0);
  return { contexts, events, cut, split: p.isSplitTurn, previous: p.previousSummary === undefined ? 'absent' :
    p.previousSummary.includes(fact) ? 'restricted' : 'public', history: part(p.messagesToSummarize), prefix: part(p.turnPrefixMessages) };
}
const rows = [];
for (const setting of ['D', 'V']) for (const state of ['keep', 'delete', 'switch']) {
  for (const layout of ['single', 'mixed', 'echo', 'derived', 'summary', 'clean']) {
    const dir = join(root, 'case-' + rows.length), cwd = join(dir, 'project'), sessions = join(dir, 'sessions');
    const files = readdirSync(sessions).filter(name => name.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const file = join(sessions, files[0]);
    if (setting === 'V') process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION = '1';
    else delete process.env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION;
    const provider = state === 'switch' ? 'fixturesecond' : 'fixturefirst';
    const before = readFileSync(file);
    const short = await attempt(file, cwd, provider, state);
    const writer = SessionManager.open(file, sessions, cwd);
    for (let i = 0; i < 6; i++) {
      writer.appendMessage({ role: 'user', content: [{ type: 'text', text: 'pad '.repeat(4096) }], timestamp: Date.now() });
      writer.appendMessage({ role: 'assistant', provider, api, model: 'root', timestamp: Date.now(),
        content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } });
    }
    const padded = await attempt(file, cwd, provider, state);
    assert.ok(readFileSync(file).subarray(0, before.length).equals(before));
    rows.push({ setting, state, layout, short, padded });
  }
}
console.log(JSON.stringify({ rows, streams }));
