// This file is a restricted child of audit_i4.mjs. No model or network provider.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentTools, getCurrentSystemPrompt, withoutInitialSystemMessage } =
  await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { occurrences, prompts, word } = await import('./i4-samples.mjs');

const provider = 'envfixture', api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const errors = [];
let current, counts;
function* finish() {}
function* lookup(sessionId) {
  const args = { sessionId, kinds: ['episodic'], limit: 50 };
  const term = yield ['memory_search', { ...args, query: word }];
  const all = yield ['memory_search', args];
  const users = result => result.hits.filter(h => h.source.type === 'user');
  const records = [];
  for (const hit of users(all)) {
    const { record } = yield ['memory_read', { id: hit.id }];
    assert.equal(record.id, hit.id);
    assert.equal(record.source.eventRef, hit.source.eventRef);
    records.push(record);
  }
  return { term: users(term).length, records };
}
function streamSimple(model, ctx, options) {
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  (async () => {
    assert.equal(model.provider, provider);
    const payload = { system: getCurrentSystemPrompt(ctx.messages), tools: getCurrentTools(ctx.messages),
      messages: withoutInitialSystemMessage(ctx.messages) };
    const visible = await options?.onPayload?.(payload, model) ?? payload;
    const last = visible.messages.at(-1);
    let input;
    if (current.pending) {
      assert.equal(last.role, 'toolResult');
      assert.equal(last.toolName, current.pending.name);
      assert.equal(last.toolCallId, current.pending.id);
      assert.ok(!last.isError && last.content.length === 1 && last.content[0].type === 'text');
      counts.receipts++;
      input = JSON.parse(last.content[0].text);
    } else {
      assert.equal(last.role, 'user');
      if (current.fresh) assert.ok(!JSON.stringify([visible.system, visible.messages]).includes(word));
    }
    const step = current.script.next(input);
    counts.frames++;
    const reason = step.done ? 'stop' : 'toolUse';
    let block;
    if (step.done) {
      current.done = true;
      current.output = step.value;
      block = { type: 'text', text: 'complete' };
    } else {
      const [name, args] = step.value;
      assert.ok(visible.tools.some(t => t.name === name));
      block = { type: 'toolCall', id: `step${++counts.calls}`, name, arguments: args };
      current.pending = block;
    }
    await options?.onResponse?.({ status: 200, headers: {} }, model);
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason, message: { ...partial, stopReason: reason, content: [block] } });
    stream.end();
  })().catch(error => {
    errors.push(error);
    stream.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', errorMessage: 'script failed' } });
    stream.end();
  });
  return stream;
}
const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });

async function run(cwd, manager, input, priorSession) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
  counts.opens++;
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(new Error(e.error)) });
    for (const text of input) {
      current = { fresh: !!priorSession, script: priorSession ? lookup(priorSession) : finish() };
      await session.prompt(text);
      if (errors.length) throw errors[0];
      assert.ok(current.done);
      assert.equal(session.getLastAssistantText(), 'complete');
    }
    return current.output;
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}

const unique = (xs, key) => new Set(xs.map(key)).size;
function inspect(manager, project, source, reply, mode) {
  const session = manager.getSessionId();
  const entries = manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'user');
  const items = entries.map(({ message: m }) => ({ role: m.role, text: typeof m.content === 'string' ? m.content :
    m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') }));
  assert.deepEqual(items.map(x => x.text), source);
  assert.equal(unique(entries, e => e.id), 4);
  const history = { items, project, session };
  const grant = { allowed: true, role: 'user', project, session };
  const { records, term } = reply;
  const multiplicities = [], orders = [];
  let resolved = 0, complete = 0, denied = 0;
  for (const record of records) {
    assert.ok(record.id.startsWith('journal:'));
    const matches = occurrences(grant, history, record);
    assert.ok(matches?.length);
    const text = source[matches[0]];
    assert.deepEqual(matches, source.flatMap((v, i) => v === text ? [i] : []));
    multiplicities.push(matches.length);
    orders.push(matches.join(','));
    if (mode === 'indexed') assert.equal(record.content, text.length > 4000 ? text.slice(0, 3997) + '...' : text);
    if (record.content === text) complete++;
    const entry = manager.getEntry(record.source.eventRef);
    if (entry && matches.some(i => entries[i].id === entry.id)) resolved++;
    for (const change of [{ allowed: false }, { role: 'assistant' }, { project: 'other' }, { session: 'other' }]) {
      assert.equal(occurrences({ ...grant, ...change }, history, record), undefined);
      denied++;
    }
  }
  const event = r => r.source.eventRef;
  const hash = r => r.metadata.contentHash;
  const ambiguous = new Set(records.filter(r => records.some(s => event(s) === event(r) && hash(s) !== hash(r))).map(event));
  assert.equal(counts.calls, counts.receipts);
  assert.equal(counts.frames, 5 + counts.calls);
  return { entries: entries.length, term_hits: term, listed: records.length, ids: unique(records, r => r.id),
    bodies: unique(records, r => r.content), full_bodies: complete, event_refs: unique(records, event),
    shared_event_refs: ambiguous.size, direct_entry_matches: resolved, content_hashes: unique(records, hash),
    multiplicities: multiplicities.sort(), distinct_match_sets: new Set(orders).size, denied, counts };
}
const rows = [];
for (const mode of ['off', 'refs', 'indexed']) {
  if (mode === 'off') delete process.env.ADAPTIVE_PI_JOURNAL_MODE;
  else process.env.ADAPTIVE_PI_JOURNAL_MODE = mode;
  for (const reopen of [false, true]) {
    for (const long of [false, true]) {
      counts = { opens: 0, frames: 0, calls: 0, receipts: 0 };
      const cwd = join(root, 'project-' + rows.length), sessions = join(root, 'sessions', String(rows.length));
      mkdirSync(cwd);
      execFileSync('git', ['init', '-q'], { cwd });
      const source = prompts(long);
      let manager = SessionManager.create(cwd, sessions);
      const id = manager.getSessionId();
      for (const batch of reopen ? source.map(p => [p]) : [source]) {
        assert.equal(manager.getSessionId(), id);
        await run(cwd, manager, batch);
        manager = SessionManager.open(manager.getSessionFile(), sessions, cwd);
      }
      assert.equal(manager.getSessionId(), id);
      const later = SessionManager.create(cwd, sessions);
      assert.notEqual(later.getSessionId(), id);
      const reply = await run(cwd, later, ['Continue.'], id);
      const project = resolveRuntimePaths({ cwd, runId: 'verify', env: process.env }).projectId;
      rows.push({ mode, reopen, long, ...inspect(manager, project, source, reply, mode) });
    }
  }
}
assert.equal(errors.length, 0);
console.log(JSON.stringify(rows));
