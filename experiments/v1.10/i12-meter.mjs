// Internal only: audit_i12_controls.py supplies the private, offline environment.
// I replaces the agent stream; K keeps it and answers only in a local adapter.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, convertToLlm } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { summarizeTrace } = await import('../../src/telemetry/trace.ts');
const { marker, names } = await import('./i11-samples.mjs');
const { schedule } = await import('./i12-stimulus.mjs');
const path = join(import.meta.dirname, '../../node_modules/@earendil-works/pi-coding-agent/examples/extensions/jev-router.ts');
const bytes = readFileSync(path);
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'cf2c9ef4baf9233faa133e99255786b00518cb4977d068c811a11b3c96f0a2d6');
const js = stripTypeScriptTypes(bytes.toString('utf8'), { mode: 'strip' });
assert.ok(!/\bimport\b/.test(js));
const { default: setup } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
let definition, current;
setup({ registerVirtualModel(m) { assert.equal(definition, undefined); definition = m; } });
const agentDir = join(root, 'observer'), physical = 'trigger-fixture';
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
const codes = ['S', 'T', 'L'];
runtime.registerProvider(physical, { api: 'local-only', apiKey: 'fixture-only', baseUrl: 'https://example.invalid',
  streamSimple(model, ctx) { return current.respond('K', model, ctx); },
  models: codes.map(id => ({ id, name: id, input: ['text'], reasoning: true, contextWindow: 272000, maxTokens: 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })) });
const key = model => `${model.provider}/${model.id}`;

async function trial(index, name, selection, boundary) {
  const folder = join(root, 'case-' + index), cwd = join(folder, 'project');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'source.txt'), 'thistle', { flag: 'wx' });
  const { projectId, paths } = resolveRuntimePaths({ cwd, runId: 'seed', env: process.env });
  const db = new MemoryStore(paths.memoryDbPath);
  try {
    db.write({ id: 'fixture-knowledge', kind: 'semantic', createdAt: 1750000000000, content: 'dunelight',
      scope: { allowedProviders: [definition.provider, physical] } }, { actorType: 'user', projectId });
  } finally { db.close(); }
  const manager = SessionManager.create(cwd, join(folder, 'sessions'));
  const events = [], frames = [], errors = [];
  const log = (type, data = {}) => { events.push({ type, ...data }); };
  let session, route;
  const stimulus = schedule(name, log, () => session);
  const inspect = pi => {
    pi.on('before_provider_headers', (_, ctx) => { log('headers', { model: key(ctx.model) }); });
    pi.on('context', (_, ctx) => { log('context', { model: key(ctx.model) }); });
    pi.on('message_end', (e, ctx) => {
      if (e.message.role === 'assistant') log('reply', { model: key(ctx.model), actual: e.message.model });
    });
    pi.on('turn_end', (e, ctx) => { log('finish', { model: key(ctx.model), at: e.messageEntryId, results: e.toolResultEntryIds }); });
    pi.registerVirtualModel({ ...definition, async route(request, ctx) {
      assert.ok(selection === 'V' && !route && manager === ctx.sessionManager);
      assert.deepEqual(request.messages, convertToLlm(manager.buildSessionProjection().messages));
      log('route', { model: key(ctx.model) });
      route = { reason: request.reason, state: request.state, messages: structuredClone(request.messages), calls: [] };
      const modelRegistry = {
        find(provider, id) { assert.ok(provider === 'openai-codex' && codes.some(k => names[k] === id)); return { provider, id }; },
        findOfType(...args) { assert.deepEqual(args, ['classifier', 'typesafe', 'jev-latest']); return 'recorder'; },
        classify(tag, args) {
          assert.equal(tag, 'recorder');
          route.calls.push(structuredClone(args));
          const complex = args.state.prompt.includes(marker) ? 0.75 : 0.25;
          return { stopReason: 'stop', answers: { complexity: { type: 'choice', probabilities: { complex } } } };
        },
      };
      route.decision = await definition.route(request, { modelRegistry });
      const target = codes.find(k => names[k] === route.decision.model.id);
      assert.ok(target && route.decision.thinkingLevel === 'high');
      return { model: runtime.getPhysicalModel(physical, target), thinkingLevel: 'high', state: route.decision.state };
    } });
  };
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  runtime.registerVirtualModel({ ...definition, route() { throw new Error('unbound route'); } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, inspect, stimulus.install] });
  await resourceLoader.reload();
  const model = selection === 'V' ? runtime.getModel(definition.provider, definition.id) : runtime.getPhysicalModel(physical, 'S');
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    sessionManager: manager, model, thinkingLevel: 'high' }));
  current = { async respond(at, target, ctx) {
    assert.ok(at === boundary && target.provider === physical && codes.includes(target.id) && frames.length < 4);
    assert.equal(Boolean(route), selection === 'V');
    log('answer', { at, model: key(target) });
    frames.push({ target: target.id, route, leaf: manager.getLeafId(), messages: structuredClone(ctx.messages) });
    route = undefined;
    const n = frames.length;
    const scripted = await stimulus.reply(target, n);
    const response = createAssistantMessageEventStream();
    for await (const event of scripted) {
      assert.ok(['start', 'done'].includes(event.type));
      if (event.type === 'done') Object.assign(event.message.usage, { input: 10 + n, output: 2, totalTokens: 12 + n });
      response.push(event);
    }
    response.end();
    return response;
  } };
  if (boundary === 'I') session.agent.streamFunction = (target, ctx) => current.respond('I', target, ctx);
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(String(e.error)) });
    await stimulus.start(false);
    assert.equal(errors.length, 0, errors[0]);
    assert.equal(session.getLastAssistantText(), 'acknowledged');
    assert.ok(!route && frames.length);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    current = undefined;
  }
  const source = readFileSync(manager.getSessionFile(), 'utf8');
  const trace = readFileSync(paths.tracePath, 'utf8');
  const summary = Object.fromEntries(summarizeTrace(trace.trim().split('\n').map(s => JSON.parse(s))));
  const record = { name, selection, boundary, events, frames, source, trace, summary };
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(record)), { flag: 'wx' });
}
mkdirSync(join(root, 'checks'));
let i = 0;
for (const name of ['plain', 'read', 'write', 'writeNote', 'writeSteer', 'writeFollow']) {
  for (const s of 'PV') for (const b of 'IK') await trial(i++, name, s, b);
}
console.log(i);
