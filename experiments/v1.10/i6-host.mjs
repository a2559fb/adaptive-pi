// One disposable writer. See audit_i6.mjs for isolation and stop handling.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, arm, script, phase] = process.argv.slice(2);
const root = process.cwd();
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(key => key.startsWith('ADAPTIVE_PI_')));
assert.ok(['off', 'refs', 'indexed'].includes(mode));
assert.ok(['base', 'probe'].includes(arm));
assert.ok(['normal', 'stop', 'retry'].includes(phase));
assert.ok((phase === 'normal' ? ['linear', 'reopen', 'fork', 'steer', 'follow', 'tool', 'clone', 'change'] :
  ['before', 'user_end', 'gap', 'linked', 'stream', 'abort', 'complete']).includes(script));
if (mode !== 'off') process.env.ADAPTIVE_PI_JOURNAL_MODE = mode;
const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentTools, getCurrentSystemPrompt, withoutInitialSystemMessage } =
  await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { SessionJournalStore } = await import('../../src/memory/journal.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { user, answer } = await import('./i5-tree.mjs');
const { hash, inspect, ledger } = await import('./i6-link.mjs');
const cwd = join(root, 'project'), dir = join(root, 'sessions'), agentDir = join(root, 'agent');
const enabled = arm === 'probe' && mode !== 'off';
const A = 'opalharbor', B = 'sageforest';
let manager;
if (phase !== 'retry') {
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  if (script === 'tool') writeFileSync(join(cwd, 'sample.txt'), 'cobalt');
  manager = SessionManager.create(cwd, dir);
  manager.appendMessage(user('opening'));
  manager.appendMessage(answer('ready'));
} else {
  manager = SessionManager.open(JSON.parse(readFileSync('locator.json')).file, dir, cwd);
}
const { projectId, mode: layout } = resolveRuntimePaths({ cwd, runId: 'probe', env: process.env });
assert.equal(layout, 'legacy');
const file = manager.getSessionFile(), sessionId = manager.getSessionId();
const locator = { projectId, file, sessionId };
if (phase === 'retry') assert.deepEqual(locator, JSON.parse(readFileSync('locator.json')));
else writeFileSync('locator.json', JSON.stringify(locator), { flag: 'wx' });
const seed = manager.getLeafId();
const faults = [], attempts = [], frames = [], stages = [];
let opens = 0, session, active, capture, links;
const stopping = phase === 'stop';
function save() {
  assert.equal(faults.length, 0);
  writeFileSync(phase + '.json', JSON.stringify({ mode, arm, script, phase, opens, frames, stages, attempts }), { flag: 'wx' });
}
function boundary(stage) {
  if (!stopping) return;
  stages.push(stage);
  if (script === stage && !['abort', 'complete'].includes(stage)) {
    save();
    process.exit(0);
  }
}

// Only the probe gives the store its UUID via the existing input.id field.
// It does not rewrite the record returned on a dedup hit or look up a prior ID.
if (enabled) {
  const append = SessionJournalStore.prototype.append;
  SessionJournalStore.prototype.append = function (input, kind) {
    if (input.sourceActor !== 'user') return append.call(this, input, kind);
    assert.equal(kind, mode);
    assert.equal(input.id, undefined);
    assert.equal(input.sessionId, sessionId);
    assert.equal(input.projectId, projectId);
    assert.equal(capture, undefined);
    const proposed = randomUUID();
    const row = append.call(this, { ...input, id: proposed }, kind);
    if (row && row.status === 'available' && row.sessionId === sessionId && row.projectId === projectId && row.sourceActor === 'user') {
      capture = { journal: row.id, first: row.id === proposed, contentHash: row.contentHash };
    }
    return row;
  };
}
function observe(pi) {
  pi.on('before_agent_start', event => {
    active = undefined;
    if (event.messageType !== 'user' || !capture) { capture = undefined; return; }
    const { journal, first } = capture;
    const row = { journal, first };
    attempts.push(row);
    active = { row, contentHash: capture.contentHash };
    capture = undefined;
    boundary('before');
  });
  pi.on('message_start', (event, ctx) => {
    if (!active || active.token || event.message.role !== 'user') return;
    const m = ctx.sessionManager;
    active.token = { object: new WeakSet([event.message]), base: m.getLeafId(),
      session: sessionId, file, cwd, contentHash: active.contentHash };
  });
  pi.on('message_end', event => { if (event.message.role === 'user') boundary('user_end'); });
  pi.on('context', (event, ctx) => {
    if (!active || active.row.context) return;
    boundary('gap');
    const { row, token } = active;
    row.context = inspect(ctx.sessionManager, token, event.messages);
    if (row.context.P) {
      links ??= ledger('links.sqlite');
      links.put(row.journal, row.context.P, row.first);
    }
    boundary('linked');
  });
  pi.on('turn_end', (_event, ctx) => {
    if (active && !active.row.turn) active.row.turn = inspect(ctx.sessionManager, active.token);
  });
  pi.on('agent_settled', () => { active = undefined; capture = undefined; });
}
// Deliberately exercise queues and replacement in BOTH arms. No access to the probe.
function stimulus(pi) {
  if (['clone', 'change'].includes(script)) pi.on('message_end', event => {
    if (event.message.role !== 'user') return;
    const message = structuredClone(event.message);
    if (script === 'change') message.content = [{ type: 'text', text: B }];
    return { message };
  });
  if (['steer', 'follow'].includes(script)) pi.on('before_agent_start', async () => {
    assert.equal(await (script === 'steer' ? session.steer(A) : session.followUp(A)), 'queued');
  });
}
const provider = 'envfixture', api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const started = Promise.withResolvers();
let aborted = false;
function streamSimple(model, ctx, options) {
  assert.equal(model.provider, provider);
  boundary('stream');
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  const tools = getCurrentTools(ctx.messages);
  const messages = withoutInitialSystemMessage(ctx.messages);
  const text = getCurrentSystemPrompt(ctx.messages).replaceAll(root, '<fixture>');
  // Keep only comparison digests, and only inside the disposable fixture.
  const input = messages.filter(m => ['user', 'assistant', 'toolResult'].includes(m.role)).map(m => [m.role, m.content]);
  frames.push({ tools: hash(JSON.stringify(tools)), bytes: Buffer.byteLength(JSON.stringify(tools)),
    input: hash(JSON.stringify(input)), system: hash(text) });
  stream.push({ type: 'start', partial });
  if (stopping && script === 'abort') {
    assert.ok(!options.signal.aborted);
    options.signal.addEventListener('abort', () => {
      aborted = true;
      stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted', errorMessage: 'aborted' } });
      stream.end();
    }, { once: true });
  } else {
    const read = script === 'tool' && frames.length === 1;
    if (read) assert.ok(tools.some(t => t.name === 'read'));
    if (script === 'tool' && !read) {
      assert.equal(messages.at(-1).role, 'toolResult');
      assert.equal(messages.at(-1).content[0].text, 'cobalt');
    }
    const block = read ? { type: 'toolCall', id: 'fixture-read', name: 'read', arguments: { path: 'sample.txt' } } :
      { type: 'text', text: 'complete' };
    const stopReason = read ? 'toolUse' : 'stop';
    stream.push({ type: 'done', reason: stopReason, message: { ...partial, content: [block], stopReason } });
    stream.end();
  }
  started.resolve();
  return stream;
}
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
async function run(prompts) {
  opens++;
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [extension, stimulus, ...(enabled ? [observe] : [])] });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: manager, model: modelRuntime.getModel(provider, 'root') }));
  try {
    await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
    for (const word of prompts) {
      const pending = session.prompt(word);
      if (stopping && script === 'abort') {
        await Promise.race([started.promise, pending.then(() => { throw new Error('stream finished before abort'); })]);
        await session.abort();
        assert.ok(aborted);
      }
      await pending;
      if (faults.length) throw faults[0];
      if (!aborted) assert.equal(session.getLastAssistantText(), 'complete');
    }
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}
if (phase === 'retry') await run([B, A]);
else if (script === 'linear') await run([A, B, A]);
else if (['reopen', 'fork'].includes(script)) {
  const inputs = script === 'fork' ? [A, A] : [A, B, A];
  for (const [i, word] of inputs.entries()) {
    if (i) manager = SessionManager.open(file, dir, cwd);
    if (i && script === 'fork') manager.branch(seed);
    await run([word]);
  }
} else await run([A]);
links?.close();
if (stopping) boundary(script);
save();
