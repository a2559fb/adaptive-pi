// Run only in the private scratch child of audit_i3.mjs. Observe, never replace,
// the native search and read outcomes. The script only sees the original payload.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(root, process.env.HOME);
assert.equal(root, process.env.TMPDIR);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, withoutInitialSystemMessage } =
  await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { MemoryRetrieval } = await import('../../src/memory/retrieval.ts');
const { bindHit } = await import('./i1-display.mjs');
const { project } = await import('./env0-probes.mjs');
const { observeAppends, rangeDeclaration, registry } = await import('./i3-view.mjs');

const query = 'tealharbor';
const body = 'ordinary fixture sentence\n'.repeat(42) + query + ' detail';
const counts = { sessions: 0, frames: 0, actions: 0, receipts: 0, native_reads: 0, fresh_session_reads: 0 };
const rows = [];
let run, idle;

// Hook only the two query/read boundaries requested by the scripted client.
// The accessor supplies the original connection, not a second handle with its own counter.
const descriptor = Object.getOwnPropertyDescriptor(MemoryStore.prototype, 'indexRevision');
const search = MemoryRetrieval.prototype.search, read = MemoryRetrieval.prototype.read;
let tapping = false;
Object.defineProperty(MemoryStore.prototype, 'indexRevision', { ...descriptor, get() {
  const value = descriptor.get.call(this);
  if (tapping) {
    tapping = false;
    run.monitor ??= observeAppends(this);
    assert.equal(run.monitor.store, this);
    run.start = run.monitor.stamp();
  }
  return value;
} });
MemoryRetrieval.prototype.search = function (q, access) {
  if (run?.arm !== 'search' || q.query !== query) return search.apply(this, arguments);
  run.arm = undefined;
  tapping = true;
  const packet = search.apply(this, arguments);
  assert.ok(!tapping && run.start);
  assert.equal(packet.hits.length, 1);
  const [hit] = packet.hits;
  assert.ok(!hit.snippet.includes(query));
  const doc = { store: run.monitor.store, retrieval: this, now: Date.now };
  run.actor = access;
  run.engine ??= registry(doc, run.monitor, () => run.actor, run.cwd);
  run.page = run.engine.issue(packet, query, run.start);
  assert.ok(run.page?.valid());
  run.strict = bindHit({ ...doc, hit, access });
  assert.equal(run.strict(access), body);
  run.receiver = this;
  return packet;
};
MemoryRetrieval.prototype.read = function (id, access) {
  if (run?.arm !== 'read') return read.apply(this, arguments);
  run.arm = undefined;
  assert.equal(this, run.receiver);
  assert.equal(id, run.page.screens.V.hits[0].id);
  run.actor = access;
  const end = run.monitor.stamp();
  const delta = Object.fromEntries(Object.entries(end).map(([k, v]) => [k, v - run.start[k]]));
  const strict = run.strict(access) === body;
  const witnessed = run.page.valid();
  const result = read.apply(this, arguments);
  assert.equal(result.record.content, body);
  const unexplained = delta.revision - delta.root - delta.journal - delta.other;
  run.edges.push({ ...delta, unexplained, strict, witnessed });
  return result;
};

async function finishBoundary() {
  const { O, V } = run.page.screens;
  const { ref, line } = O.hits[0].location;
  const a = await run.engine.open({ ref, offset: line, limit: 1 });
  const b = await run.engine.open({ id: V.hits[0].id, view: V.view, offset: line, limit: 1 });
  const edge = run.edges.at(-1);
  assert.equal(a, b);
  assert.equal(a, edge.witnessed ? body.split('\n').at(-1) : undefined);
  edge.both_ranges = a !== undefined;
  run.page.release();
}

function* seed(source) {
  if (source === 'M') yield { name: 'memory_write', args: { kind: 'semantic', content: body } };
}
function* look(source) {
  let original;
  for (let n = 0; n < 2; n++) {
    const result = yield { name: 'memory_search', args: { query } };
    assert.equal(result.hits.length, 1);
    const [hit] = result.hits;
    assert.equal(hit.kind, source === 'M' ? 'semantic' : 'episodic');
    assert.equal(hit.id.startsWith('journal:'), source !== 'M');
    original ??= hit.id;
    assert.equal(hit.id, original);
    const extra = source === 'J+' ? `Visible unrelated text ${n}.` : undefined;
    yield { name: 'memory_read', args: { id: hit.id }, extra };
  }
  return original;
}
function* resume(id) { yield { name: 'memory_read', args: { id } }; }

const provider = 'envfixture', api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
async function step(payload) {
  counts.frames++;
  const last = payload.messages.at(-1);
  let reply;
  if (run.pending) {
    assert.equal(last.role, 'toolResult');
    assert.equal(last.toolCallId, run.pending.id);
    assert.equal(last.toolName, run.pending.name);
    assert.ok(!last.isError && last.content.length === 1 && last.content[0].type === 'text');
    counts.receipts++;
    reply = JSON.parse(last.content[0].text);
    if (last.toolName === 'memory_read') {
      assert.equal(reply.record.content, body);
      assert.equal(reply.record.id, run.pending.arguments.id);
      counts.native_reads++;
      if (run.monitor) await finishBoundary();
      else counts.fresh_session_reads++;
    }
    assert.equal(run.arm, undefined);
  } else {
    assert.equal(last.role, 'user');
    if (!idle) {
      const native = project(payload, root);
      const extended = project({ ...payload, tools: payload.tools.map(t => t.name === 'memory_read' ? rangeDeclaration(t) : t) }, root);
      assert.deepEqual(native.tools, extended.tools);
      assert.equal(native.user_matches, true);
      idle = { native: native.bytes, extended: extended.bytes };
    }
  }
  const next = run.program.next(reply);
  if (next.done) {
    run.result = next.value;
    run.finished = true;
    return [{ type: 'text', text: 'complete' }];
  }
  const { name, args, extra } = next.value;
  assert.ok(payload.tools.some(t => t.name === name));
  if (name === 'memory_search') run.arm = 'search';
  if (name === 'memory_read' && run.monitor) run.arm = 'read';
  const call = { type: 'toolCall', id: `step${++counts.actions}`, name, arguments: args };
  run.pending = call;
  return extra ? [{ type: 'text', text: extra }, call] : [call];
}
const faults = [];
function streamSimple(model, ctx, options) {
  const stream = createAssistantMessageEventStream();
  const base = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  (async () => {
    assert.equal(model.provider, provider);
    assert.equal(model.id, 'root');
    const payload = { system: getCurrentSystemPrompt(ctx.messages), tools: getCurrentTools(ctx.messages),
      messages: withoutInitialSystemMessage(ctx.messages) };
    const content = await step(await options?.onPayload?.(payload, model) ?? payload);
    await options?.onResponse?.({ status: 200, headers: {} }, model);
    const reason = content.at(-1).type === 'toolCall' ? 'toolUse' : 'stop';
    stream.push({ type: 'start', partial: base });
    stream.push({ type: 'done', reason, message: { ...base, content, stopReason: reason } });
    stream.end();
  })().catch(error => {
    faults.push(error);
    stream.push({ type: 'error', reason: 'error', error: { ...base, stopReason: 'error', errorMessage: 'script failed' } });
    stream.end();
  });
  return stream;
}
const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
const sessions = new Set();
async function sessionAt(cwd, program, prompt = 'Continue the task.') {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension] });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(cwd, join(root, 'sessions', String(rows.length)));
  assert.ok(!sessions.has(sessionManager.getSessionId()));
  sessions.add(sessionManager.getSessionId());
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager, model: modelRuntime.getModel(provider, 'root') });
  run = { program, cwd, edges: [] };
  counts.sessions++;
  try {
    await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
    await session.prompt(prompt);
    if (faults.length) throw faults[0];
    assert.ok(run.finished);
    assert.equal(session.getLastAssistantText(), 'complete');
    return { result: run.result, edges: run.edges };
  } finally {
    run.monitor?.close();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    run = undefined;
  }
}
try {
  for (const index of [true, false]) {
    if (!index) process.env.ADAPTIVE_PI_TELEMETRY_INDEX = '0';
    for (const source of ['M', 'J', 'J+']) {
      if (source === 'M') delete process.env.ADAPTIVE_PI_JOURNAL_MODE;
      else process.env.ADAPTIVE_PI_JOURNAL_MODE = 'indexed';
      const cwd = join(root, `fixture-${rows.length}`);
      mkdirSync(cwd);
      execFileSync('git', ['init', '-q'], { cwd });
      await sessionAt(cwd, seed(source), source === 'M' ? undefined : body);
      const { result, edges } = await sessionAt(cwd, look(source));
      assert.equal(edges.length, 2);
      await sessionAt(cwd, resume(result));
      rows.push({ source, telemetry_index: index, edges });
    }
  }
  assert.equal(counts.actions, counts.receipts);
  assert.equal(counts.frames, counts.sessions + counts.actions);
  assert.equal(counts.fresh_session_reads, rows.length);
  assert.equal(faults.length, 0);
  console.log(JSON.stringify({ counts, rows, idle }));
} finally {
  Object.defineProperty(MemoryStore.prototype, 'indexRevision', descriptor);
  MemoryRetrieval.prototype.search = search;
  MemoryRetrieval.prototype.read = read;
}
