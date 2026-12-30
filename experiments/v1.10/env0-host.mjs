// A deterministic Pi transport, not a model or a replacement tool implementation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { childSteps, empty, json, measure, project, trackedFiles } from './env0-probes.mjs';
import { checkAlternatives } from './env0-controls.mjs';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false, 'use audit_env0.mjs');
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(name => name.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, withoutInitialSystemMessage } =
  await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');

const marker = 'citrinevalleyrecord';
const provider = 'envfixture';
const api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const counts = { root_sessions: 0, worker_sessions: 0, root_calls: 0, worker_calls: 0, paired_results: 0, script_frames: 0 };
const active = new Map();
const faults = [];

// Receive only the normal visible tool result, never extension `details` or the private event index.
function respond(model, payload) {
  const actor = model.id;
  assert.equal(model.provider, provider);
  assert.ok(['root', 'worker'].includes(actor));
  const run = active.get(actor);
  assert.ok(run && !run.finished, 'unscheduled script frame');
  const { messages, tools } = payload;
  let input;
  if (!run.first) {
    counts[`${actor}_sessions`]++;
    run.first = project(payload, root);
    if (run.contextCase) {
      const count = s => s.split(marker).length - 1;
      run.marker = { system: count(payload.system), messages: count(JSON.stringify(messages)) };
    }
    assert.equal(messages.at(-1).role, 'user');
    input = undefined;
  } else {
    const last = messages.at(-1);
    assert.equal(last.role, 'toolResult');
    assert.equal(last.toolCallId, run.pending.id);
    assert.equal(last.toolName, run.pending.name);
    assert.ok(last.content.every(c => c.type === 'text'));
    input = { text: last.content.map(c => c.text).join('\n'), error: last.isError };
    counts.paired_results++;
  }
  const next = run.program.next(input);
  counts.script_frames++;
  if (next.done) {
    run.finished = true;
    run.result = next.value;
    return { type: 'text', text: 'complete' };
  }
  const { name, args } = next.value;
  assert.ok(tools.some(tool => tool.name === name), `undeclared tool ${name}`);
  if (name === 'spawn_agent') {
    assert.equal(actor, 'root');
    assert.equal(args.resourceId, 'envfixture/worker');
    assert.ok(!active.has('worker'));
    active.set('worker', { program: run.contextCase ? empty() : childSteps(), contextCase: run.contextCase });
  }
  counts[`${actor}_calls`]++;
  run.pending = { type: 'toolCall', id: `step${counts.script_frames}`, name, arguments: args };
  return run.pending;
}

function streamSimple(model, context, options) {
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider, model: model.id, usage, timestamp: Date.now(), content: [], stopReason: 'stop' };
  (async () => {
    const payload = { system: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages),
      messages: withoutInitialSystemMessage(context.messages) };
    const visible = await options?.onPayload?.(payload, model) ?? payload;
    const block = respond(model, visible);
    await options?.onResponse?.({ status: 200, headers: {} }, model);
    const reason = block.type === 'toolCall' ? 'toolUse' : 'stop';
    const message = { ...partial, content: [block], stopReason: reason };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason, message });
    stream.end();
  })().catch(error => {
    faults.push(error);
    stream.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', errorMessage: 'script rejected' } });
    stream.end();
  });
  return stream;
}

const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, {
  api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: ['root', 'worker'].map(id => ({ id, name: id, input: ['text'], reasoning: false,
    contextWindow: 256000, maxTokens: 8192, cost })),
});

function init(cwd, files = trackedFiles) {
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  for (const [file, body] of Object.entries(files)) writeFileSync(join(cwd, file), body);
  git('add', '.');
  git('-c', 'user.email=fixture', '-c', 'user.name=fixture', 'commit', '-q', '--no-gpg-sign', '-m', 'base');
}

async function runSession(mode, prompt, program, reopen, options = {}) {
  for (const key of ['memory', 'compute', 'prompt']) {
    const name = 'ADAPTIVE_PI_' + key.toUpperCase() + '_MODE';
    if (options[key]) process.env[name] = options[key];
    else delete process.env[name];
  }
  assert.ok(['H', 'P', 'J'].includes(mode));
  if (mode === 'J') process.env.ADAPTIVE_PI_JOURNAL_MODE = 'indexed';
  else delete process.env.ADAPTIVE_PI_JOURNAL_MODE;
  const projectDir = options.contextCase ?? mode;
  const cwd = join(root, projectDir);
  const dir = join(root, 'sessions', projectDir);
  const manager = reopen ? SessionManager.open(reopen, dir, cwd) : SessionManager.create(cwd, dir);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    ...(options.rootDefaults ? {} : { noContextFiles: true }), noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: mode === 'H' ? [] : [extension] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    ...(options.extraTools ? { tools: ['+ls', '+find', '+grep'] } : {}),
    sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
  const script = { program, contextCase: options.contextCase };
  active.set('root', script);
  try {
    await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
    await session.prompt(prompt);
    if (faults.length) throw faults[0];
    assert.ok(script.finished, `script incomplete: ${session.messages.at(-1)?.errorMessage ?? 'no result'}`);
    assert.equal(session.getLastAssistantText(), 'complete');
    return { first: script.first, result: script.result, marker: script.marker, file: manager.getSessionFile(), id: manager.getSessionId() };
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    active.delete('root');
  }
}

for (const mode of ['H', 'P', 'J']) init(join(root, mode));
function verifiedCounts(workers = 1) {
  assert.equal(faults.length, 0);
  assert.equal(counts.worker_sessions, workers);
  assert.ok(active.get('worker').finished);
  assert.equal(counts.paired_results, counts.root_calls + counts.worker_calls);
  assert.equal(counts.script_frames, counts.root_sessions + counts.worker_sessions + counts.paired_results);
  return { ...counts };
}
const { refs, ...data } = await measure(runSession);
const primary = verifiedCounts();
const controls = await checkAlternatives(runSession, data, refs, () => {
  writeFileSync(join(root, 'P', '.gitignore'), '.adaptive-pi/\n', { flag: 'wx' });
});
const afterControls = verifiedCounts();
const difference = (a, b) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v - b[k]]));
controls.local_script = difference(afterControls, primary);

function* contextCheck(workspace) {
  const start = yield* json('spawn_agent', {
    resourceId: 'envfixture/worker', objective: 'Finish.', workspace, tools: ['read'],
  });
  const [result] = yield* json('wait_agents', { agentIds: [start.agentId] });
  assert.equal(result.status, 'completed');
  assert.equal(result.agentId, start.agentId);
  assert.equal(result.summary, 'complete');
}
const rows = [];
for (const file of ['GUIDE.md', 'AGENTS.md']) {
  for (const rootDefaults of [true, false]) {
    for (const workspace of ['readonly', 'isolated']) {
      active.delete('worker');
      const contextCase = 'context-' + rows.length;
      init(join(root, contextCase), { [file]: marker + '\n' });
      const result = await runSession('P', 'Finish.', contextCheck(workspace), undefined, { contextCase, rootDefaults });
      const worker = active.get('worker');
      assert.ok(worker.finished && worker.contextCase === contextCase);
      assert.deepEqual(result.marker, { system: Number(rootDefaults && file === 'AGENTS.md'), messages: 0 });
      assert.equal(worker.marker.messages, 0);
      if (file === 'GUIDE.md') assert.equal(worker.marker.system, 0);
      rows.push({ file, root_defaults: rootDefaults, workspace, root: result.marker, worker: worker.marker });
    }
  }
}
const context = { rows, local_script: difference(verifiedCounts(1 + rows.length), afterControls) };
assert.equal(context.local_script.worker_calls, 0);
console.log(JSON.stringify({ model_requests: 0, natural_continuations: 0, local_script: primary, ...data, controls, context }));
