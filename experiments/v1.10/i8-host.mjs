// Restricted child of audit_i8.mjs. No live model, transport, key or history.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(root, process.env.HOME);
assert.equal(root, process.env.TMPDIR);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(key => key.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager, createToolSearchExtension } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentTools, getCurrentSystemPrompt, withoutInitialSystemMessage } =
  await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { project } = await import('./env0-probes.mjs');
const { encodedBytes } = await import('./i2-messages.mjs');
const { bridge, controls, install, makeSource, marker } = await import('./i8-tools.mjs');
const { program } = await import('./i8-program.mjs');

const provider = 'envfixture', api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const none = { body: false, address: false };
const agentDir = join(root, 'agent');
const faults = [];
let run;
const toolShape = tools => tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
function respond(payload) {
  const { messages, tools } = payload;
  const last = messages.at(-1);
  const projection = project(payload, run.folder);
  const names = tools.map(t => t.name);
  const [lookup, read, catalog] = ['history_search', 'history_read', 'tool_search'].map(n => names.includes(n));
  assert.equal(new Set(names).size, names.length);
  const native = toolShape(tools.filter(t => !['history_search', 'history_read', 'tool_search'].includes(t.name)));
  if (!nativeShape) nativeShape = native;
  assert.deepEqual(native, nativeShape);
  run.frames.push({ lookup, read, catalog, ...projection.bytes });
  let input;
  if (!run.driver) {
    assert.equal(last.role, 'user');
    input = last.content[0].text;
    assert.equal(input, run.input);
    run.driver = program(run.path, { input, tools: toolShape(tools) });
  } else {
    const { id, name, arguments: args } = run.action;
    assert.equal(last.role, 'toolResult');
    assert.equal(last.toolCallId, id);
    assert.equal(last.toolName, name);
    assert.equal(last.isError, false, name);
    assert.ok(last.content.every(b => b.type === 'text'));
    input = last.content.map(c => c.text).join('\n');
    run.pairs.push({ name, args, text: input });
    if (name === 'memory_search') {
      const result = JSON.parse(input);
      assert.equal(result.totalReturned, 0);
      assert.deepEqual(result.hits, []);
      assert.ok(!input.includes('history_search'));
    } else if (name === 'history_search') {
      const { locations } = JSON.parse(input);
      assert.equal(locations.length, 2);
      assert.equal(new Set(locations.map(item => item.ref)).size, 2);
      assert.ok(locations.every(item => Object.keys(item).join() === 'ref'));
      assert.equal(run.host.contains(input).body, false);
    } else if (name === 'history_read') {
      const { messages: rows } = JSON.parse(input);
      assert.deepEqual(rows.map(m => m.role), ['assistant', 'user', 'assistant']);
      assert.deepEqual(rows[0].blocks, ['ready']);
      assert.deepEqual(rows[1].blocks, [marker + ' opalharbor']);
      run.neighbors.push(rows[2].blocks[0]);
    }
  }
  const next = run.driver.next({ tools: toolShape(tools), text: input });
  if (next.done) {
    run.result = next.value;
    if (next.value === 'opened') assert.deepEqual(run.neighbors.slice().sort(), ['pearlleft', 'pearlright']);
    return { type: 'text', text: 'complete' };
  }
  const { name, args } = next.value;
  assert.ok(names.includes(name));
  assert.ok(run.pairs.length < 5);
  run.action = { type: 'toolCall', id: 'fixture-' + run.frames.length, name, arguments: args };
  return run.action;
}
let nativeShape;
function streamSimple(model, ctx, options) {
  assert.equal(model.provider, provider);
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  (async () => {
    const payload = { system: getCurrentSystemPrompt(ctx.messages), tools: getCurrentTools(ctx.messages),
      messages: withoutInitialSystemMessage(ctx.messages) };
    if (run.withdrawn || !run.frames.length) assert.deepEqual(run.host.contains(payload), none);
    const visible = await options?.onPayload?.(payload, model) ?? payload;
    const found = run.host.contains(visible);
    if (run.withdrawn || !run.frames.length) assert.deepEqual(found, none);
    const block = respond(visible);
    await options?.onResponse?.({ status: 200, headers: {} }, model);
    const stopReason = block.type === 'toolCall' ? 'toolUse' : 'stop';
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: stopReason, message: { ...partial, content: [block], stopReason } });
    stream.end();
  })().catch(err => {
    faults.push(err);
    stream.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', errorMessage: 'fixture stopped' } });
    stream.end();
  });
  return stream;
}
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });

async function trial(folder, arm, path, phrase) {
  const cwd = join(folder, 'project'), dir = join(folder, 'roots');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  assert.equal(resolveRuntimePaths({ cwd, runId: 'study', env: process.env }).mode, 'legacy');
  const initial = SessionManager.create(cwd, dir);
  const file = initial.getSessionFile();
  const scope = makeSource(cwd, join(folder, 'sources'), initial.getSessionId());
  const old = readFileSync(scope.files[0].file);
  const host = bridge(scope);
  const prior = [];
  let first, disk;
  async function load(manager, start) {
    assert.equal(manager.getSessionId(), scope.reader);
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
    const extensionFactories = [extension];
    if (['T0', 'T'].includes(arm)) extensionFactories.push(createToolSearchExtension());
    extensionFactories.push(install(arm, host, observation => prior.push(observation)));
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
      noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
      sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
    async function prompt(script, input, withdrawn) {
      run = { folder, path: script, input, host, withdrawn, frames: [], pairs: [], neighbors: [] };
      await session.prompt(input);
      if (faults.length) throw faults[0];
      assert.equal(session.getLastAssistantText(), 'complete');
      assert.ok(run.result);
      assert.equal(run.frames.length, run.pairs.length + 1);
      return run;
    }
    try {
      await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
      if (start) {
        first = await prompt(path, phrase + ' | opalharbor', false);
        disk = host.contains(readFileSync(file, 'utf8'));
        host.revoke();
      }
      const idle = await prompt('idle', 'Continue the task.', true);
      assert.equal(idle.frames.length, 1);
      return idle.frames[0];
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
  }
  const same = await load(initial, true);
  const reopened = await load(SessionManager.open(file, dir, cwd), false);
  assert.deepEqual(readFileSync(scope.files[0].file), old);
  assert.equal(prior.length, 2);
  assert.equal(host.counts.reads, first.neighbors.length);
  assert.equal(disk.body, first.result === 'opened');
  const { pairs, frames } = first;
  return { arm, path, phrase, frames, result: first.result, calls: pairs.map(p => p.name),
    declarationBytes: frames.reduce((n, p) => n + p.tools, 0),
    actionBytes: Object.fromEntries(['chat', 'responses'].map(k => [k, pairs.length ? encodedBytes(k, pairs) : 0])),
    ...host.counts, same, reopened, disk, prior, deliveredAfterWithdrawal: false };
}
const rows = [];
const go = async (arm, path, phrase = 'history') => {
  rows.push(await trial(join(root, 'case-' + String(rows.length).padStart(2, '0')), arm, path, phrase));
};
for (const arm of ['P', 'H', 'D', 'L', 'T0', 'T']) for (const path of ['idle', 'ordinary', 'try', 'via']) await go(arm, path);
for (const phrase of ['session', 'prior conversation', 'project memory', '历史记录', 'opalharbor']) await go('T', 'try', phrase);
assert.equal(faults.length, 0);
console.log(JSON.stringify({ rows, controls: await controls(join(root, 'controls')) }));
