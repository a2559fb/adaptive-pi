// Internal only. Observe one synthetic SDK turn; neither the example's
// classifier nor the physical provider has a transport here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, convertToLlm } =
  await import('@earendil-works/pi-coding-agent');
const { getCurrentSystemPrompt, createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { marker, names } = await import('./i11-samples.mjs');
const { reduce, permit, denied, userText } = await import('./i11-input.mjs');
const source = readFileSync(join(import.meta.dirname, '../../node_modules/@earendil-works/pi-coding-agent/examples/extensions/jev-router.ts'));
assert.equal(createHash('sha256').update(source).digest('hex'), 'cf2c9ef4baf9233faa133e99255786b00518cb4977d068c811a11b3c96f0a2d6');
const js = stripTypeScriptTypes(source.toString('utf8'), { mode: 'strip' });
assert.ok(!/\bimport\b/.test(js));
const { default: setup } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
let definition;
setup({ registerVirtualModel(m) { assert.equal(definition, undefined); definition = m; } });
const memoryTag = 'dunelight', userTag = 'reedstone', physical = 'delivery-fixture';
const agentDir = join(root, 'observer'), api = 'local-only';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null, refreshOnCreate: false,
  allowModelNetwork: false });
let run, providerCalls = 0;
runtime.registerProvider(physical, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid',
  streamSimple() { providerCalls++; throw new Error('provider forbidden'); },
  models: ['S', 'T'].map(id => ({ id, name: id, input: ['text'], reasoning: true, contextWindow: 272000, maxTokens: 128000, cost })) });

function bind(request) {
  const projection = run.manager.buildSessionProjection(), messages = [], origins = [], grants = [];
  for (const e of projection.entries) for (const m of e.messages) {
    for (const converted of convertToLlm([m])) {
      origins.push({ entry: e.sourceEntry.id, index: messages.length, role: m.role });
      if (m.role === 'user' && e.sourceEntry.type === 'message' && e.sourceEntry.message.role === 'user') {
        assert.equal(userText(m), run.input);
        grants.push(e.sourceEntry.id);
      }
      messages.push(converted);
    }
  }
  assert.equal(grants.length, 1);
  assert.ok(same(messages, request.messages), 'router vs branch projection');
  const scope = { session: run.manager.getSessionId(), leaf: run.manager.getLeafId(), generation: 1, recipient: 'local-classifier' };
  return { messages: request.messages, origins, scope, grants };
}
async function inspect(request, arm, binding) {
  const log = {}, calls = [];
  const check = permit(binding, { grants: new Set(binding.grants), scope: { ...binding.scope } });
  const modelRegistry = {
    find(provider, id) { assert.ok(provider === 'openai-codex' && [names.S, names.T].includes(id)); return { provider, id }; },
    findOfType(...args) { assert.deepEqual(args, ['classifier', 'typesafe', 'jev-latest']); return 'recorder'; },
    classify(tag, args) {
      assert.equal(tag, 'recorder');
      if (arm === 'G') check(request.messages, request.messages.findLastIndex(m => m.role === 'user'));
      calls.push(structuredClone(args));
      const complex = args.state.prompt.includes(marker) ? 0.75 : 0.25;
      return { stopReason: 'stop', answers: { complexity: { type: 'choice', probabilities: { complex } } } };
    },
  };
  try {
    const view = reduce(request, arm, check, log);
    const decision = await definition.route(view, { modelRegistry });
    assert.equal(calls.length, 1);
    return { calls, decision, log };
  } catch (error) {
    if (arm !== 'G' || error !== denied) throw error;
    assert.equal(calls.length, 0);
    assert.equal(log.text, undefined);
    return { calls, blocked: true, log };
  }
}
runtime.registerVirtualModel({ ...definition, async route(request) {
  run.order.push('route');
  assert.ok(request.reason === 'user' && !request.state && !request.previous && !request.failed && request.thinkingLevel === 'high');
  const binding = bind(request);
  run.binding = structuredClone(binding);
  run.system = getCurrentSystemPrompt(request.messages);
  for (const arm of ['F', 'Q', 'G']) run[arm] = await inspect(request, arm, binding);
  for (const result of [run.Q, run.G]) if (!result.blocked) {
    assert.ok(same(result.calls, run.F.calls) && same(result.decision, run.F.decision), 'changed routing input');
  }
  // Preserve the unmodified callback decision as an inert catalog label only.
  const { model, thinkingLevel, state } = run.F.decision;
  return { model: runtime.getPhysicalModel(physical, model.id === names.S ? 'S' : 'T'), thinkingLevel, state };
} });
function boundary(model, context) {
  run.order.push('inspect');
  assert.equal(model.provider, physical);
  run.target = model.id;
  run.boundary = structuredClone(context.messages);
  const response = createAssistantMessageEventStream();
  const message = { role: 'assistant', provider: physical, model: model.id, api, timestamp: Date.now(),
    content: [{ type: 'text', text: 'acknowledged' }], stopReason: 'stop', usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
  response.push({ type: 'start', partial: { ...message, content: [] } });
  response.push({ type: 'done', reason: 'stop', message });
  response.end();
  return response;
}
function configure(mode) {
  for (const k of ['MEMORY_MODE', 'MEMORY_DISCLOSURE', 'RECALL_DELIVERY']) delete process.env['ADAPTIVE_PI_' + k];
  if (mode === 'M' || mode === 'S') {
    process.env.ADAPTIVE_PI_MEMORY_MODE = 'auto_recall';
    process.env.ADAPTIVE_PI_RECALL_DELIVERY = mode === 'S' ? 'system' : 'message';
  }
  if (mode === 'C' || mode === 'R') process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = mode === 'C' ? 'counts' : 'recall';
}
async function trial(index, mode, position, authorized) {
  configure(mode);
  const parent = join(root, 'case-' + index), cwd = join(parent, 'project');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  const { projectId, paths } = resolveRuntimePaths({ cwd, runId: 'seed', env: process.env });
  const db = new MemoryStore(paths.memoryDbPath);
  try {
    db.write({ id: 'fixture-knowledge', kind: 'semantic', createdAt: 1750000000000,
      content: 'orchidpier ' + memoryTag + (position === 'memory' ? ' ' + marker : ''),
      scope: { allowedProviders: authorized ? [definition.provider, physical] : ['unrelated'] } }, { actorType: 'user', projectId });
  } finally { db.close(); }
  const manager = SessionManager.create(cwd, join(parent, 'sessions'));
  const input = 'orchidpier ' + userTag + (position === 'user' ? ' ' + marker : '');
  run = { manager, order: [], input };
  const observer = pi => pi.on('context', (event, ctx) => {
    assert.equal(ctx.model.provider, definition.provider);
    run.order.push('context');
    run.context = structuredClone(event.messages);
  });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, observer] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    sessionManager: manager, model: runtime.getModel(definition.provider, definition.id), thinkingLevel: 'high' });
  session.agent.streamFunction = boundary;
  const errors = [];
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(e.error) });
    await session.prompt(input);
    assert.equal(errors.length, 0);
    assert.deepEqual(run.order, ['route', 'context', 'inspect']);
    assert.equal(session.getLastAssistantText(), 'acknowledged');
    assert.equal(providerCalls, 0);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  const { manager: unused, ...record } = run;
  record.source = readFileSync(manager.getSessionFile(), 'utf8');
  const { origins, messages } = run.binding;
  const last = messages.findLastIndex(m => m.role === 'user');
  const proposal = run.F.calls[0].state.prompt;
  assert.equal(proposal, userText(messages[last]));
  const contains = (list, tag) => list.some(m => m.role === 'user' && userText(m).includes(tag));
  const system = run.system.includes(memoryTag), body = contains(messages, memoryTag);
  const boundarySystem = getCurrentSystemPrompt(run.boundary).includes(memoryTag);
  const boundaryUser = contains(run.boundary, memoryTag);
  if (!authorized) assert.ok(!system && !body && !proposal.includes(memoryTag) && !boundarySystem && !boundaryUser);
  const row = { mode, position, authorized, origin: origins[last].role, userPresent: contains(messages, userTag),
    memorySystem: system, memoryUser: body, memoryProposal: proposal.includes(memoryTag), original: input === proposal,
    boundarySystem, boundaryUser, chosen: run.target, changed: run.target !== (position === 'user' ? 'S' : 'T'),
    gated: !!run.G.blocked, order: run.order };
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(record)), { flag: 'wx' });
  return row;
}
mkdirSync(join(root, 'checks'));
const rows = [];
for (const mode of 'DSMCR') for (const position of ['user', 'memory']) for (const authorized of [true, false]) {
  rows.push(await trial(rows.length, mode, position, authorized));
}
console.log(JSON.stringify(rows));
