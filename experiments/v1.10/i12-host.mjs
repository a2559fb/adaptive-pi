// Internal worker. Use audit_i12.py, never start with a real HOME or project.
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
const { default: extension } = await import('../../src/extension.ts');
const { MemoryStore } = await import('../../src/memory/store.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { marker, names } = await import('./i11-samples.mjs');
const { scripts, observer, deliveries, compare } = await import('./i12-events.mjs');
const { schedule } = await import('./i12-stimulus.mjs');

const bytes = readFileSync(join(import.meta.dirname, '../../node_modules/@earendil-works/pi-coding-agent/examples/extensions/jev-router.ts'));
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'cf2c9ef4baf9233faa133e99255786b00518cb4977d068c811a11b3c96f0a2d6');
const js = stripTypeScriptTypes(bytes.toString('utf8'), { mode: 'strip' });
assert.ok(!/\bimport\b/.test(js));
const { default: setup } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
let definition;
setup({ registerVirtualModel(m) { assert.equal(definition, undefined); definition = m; } });
const agentDir = join(root, 'observer'), physical = 'trigger-fixture';
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
let providers = 0;
const targets = ['S', 'T', 'L'];
runtime.registerProvider(physical, { api: 'local-only', apiKey: 'fixture-only', baseUrl: 'https://example.invalid',
  streamSimple() { providers++; throw new Error('provider forbidden'); },
  models: targets.map(id => ({ id, name: id, input: ['text'], reasoning: true, contextWindow: 272000, maxTokens: 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })) });

function seed(cwd) {
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'source.txt'), 'thistle', { flag: 'wx' });
  const { projectId, paths } = resolveRuntimePaths({ cwd, runId: 'seed', env: process.env });
  const db = new MemoryStore(paths.memoryDbPath);
  try {
    db.write({ id: 'fixture-knowledge', kind: 'semantic', createdAt: 1750000000000, content: 'dunelight',
      scope: { allowedProviders: [definition.provider, physical] } }, { actorType: 'user', projectId });
  } finally { db.close(); }
}

async function dispatch(frame, request) {
  const modelRegistry = {
    find(provider, id) {
      assert.ok(provider === 'openai-codex' && targets.some(k => id === names[k]));
      return { provider, id };
    },
    findOfType(...args) { assert.deepEqual(args, ['classifier', 'typesafe', 'jev-latest']); return 'recorder'; },
    classify(tag, args, options) {
      assert.equal(tag, 'recorder');
      assert.equal(options.signal, request.signal);
      frame.calls.push(structuredClone(args));
      const complex = args.state.prompt.includes(marker) ? 0.75 : 0.25;
      return { stopReason: 'stop', answers: { complexity: { type: 'choice', probabilities: { complex } } } };
    },
  };
  const decision = await definition.route(request, { modelRegistry });
  frame.decision = structuredClone(decision);
  const code = targets.find(k => names[k] === decision.model.id);
  assert.ok(code && decision.thinkingLevel === 'high');
  return { model: runtime.getPhysicalModel(physical, code), thinkingLevel: 'high', state: decision.state };
}
const identity = item => item && { provider: item.model.provider, id: item.model.id, level: item.thinkingLevel };

async function open(trial, reopened) {
  const { folder, name, config, frames, events, sources } = trial;
  const cwd = join(folder, 'project'), dir = join(folder, 'sessions');
  if (config === 'C' && !reopened) process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = 'counts';
  else delete process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE;
  const manager = reopened ? SessionManager.open(trial.file, dir, cwd) : SessionManager.create(cwd, dir);
  const log = (type, data = {}) => {
    const event = { type, ...data };
    events.push(event);
    return event;
  };
  log('open', { reopened, leaf: manager.getLeafId(), session: manager.getSessionId() });
  const truth = deliveries(), checkpoint = observer();
  let session, frame;
  const stimulus = schedule(name, log, () => session);
  function monitor(pi) {
    pi.on('input', e => { log('input', { text: e.text, source: e.source, mode: e.streamingBehavior }); });
    pi.on('before_agent_start', e => { log('before', { kind: e.messageType, text: e.prompt }); });
    pi.on('turn_start', (e, ctx) => {
      assert.equal(ctx.sessionManager, manager);
      log('turn', { at: checkpoint.start(ctx.sessionManager), index: e.turnIndex });
    });
    pi.on('turn_end', e => { log('finish', { at: e.messageEntryId, index: e.turnIndex, results: e.toolResultEntryIds }); });
    pi.on('context', (e, ctx) => {
      assert.equal(ctx.model.provider, definition.provider);
      assert.ok(frame && !frame.context);
      log('context');
      frame.context = structuredClone(e.messages);
    });
    pi.registerVirtualModel({ ...definition, async route(request, ctx) {
      assert.equal(ctx.sessionManager, manager);
      assert.ok(frames.length < 5 && !request.signal?.aborted);
      const m = ctx.sessionManager, leaf = m.getLeafId();
      const turn = checkpoint.take(m, request.signal);
      const branch = m.getBranch(), positions = [], messages = [];
      for (const e of m.buildSessionProjection().entries) for (const message of e.messages) {
        const converted = convertToLlm([message]);
        assert.equal(converted.length, 1);
        positions.push({ entry: e.sourceEntry.id, role: message.role });
        messages.push(converted[0]);
      }
      assert.ok(same(messages, request.messages), 'route vs projection');
      const slots = compare(request, positions, branch, turn);
      frame = { leaf, positions, slots, delivered: truth.flush(branch, positions), messages: structuredClone(request.messages),
        reason: request.reason, selected: identity(request), previous: identity(request.previous), failed: identity(request.failed),
        failure: structuredClone(request.failed?.message), state: structuredClone(request.state), calls: [] };
      log('route', { frame: frames.length });
      frames.push(frame);
      const response = await dispatch(frame, request);
      assert.equal(m.getLeafId(), leaf);
      return response;
    } });
  }
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: name.startsWith('retry'), maxRetries: 1, baseDelayMs: 1 },
    compaction: { enabled: false }, ...(name === 'batch' ? { steeringMode: 'all' } : {}) });
  // The placeholder makes initial selection/restoration possible. Only the
  // extension registration, with the live extension context, may handle it.
  runtime.registerVirtualModel({ ...definition, route() { throw new Error('unbound route'); } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, monitor, stimulus.install] });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    sessionManager: manager, model: runtime.getModel(definition.provider, definition.id), thinkingLevel: 'high' }));
  session.agent.streamFunction = async (model, context) => {
    assert.ok(frame?.context && !frame.stream && model.provider === physical);
    log('stream');
    frame.stream = structuredClone(context.messages);
    frame.target = model.id;
    return stimulus.reply(model, frames.length);
  };
  const errors = [];
  const off = session.subscribe(e => {
    if (e.type === 'message_end') {
      const event = log('end', { role: e.message.role, ...(e.message.role === 'user' ? { content: structuredClone(e.message.content) } : {}) });
      truth.end(e.message, event);
    } else if (e.type === 'auto_retry_start' || e.type === 'auto_retry_end') {
      log(e.type, { attempt: e.attempt, success: e.success });
    }
  });
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(String(e.error)) });
    await stimulus.start(reopened);
    assert.equal(errors.length, 0, errors[0]);
    assert.equal(providers, 0);
    assert.equal(session.getLastAssistantText(), 'acknowledged');
    truth.done();
  } finally {
    off();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  trial.file = manager.getSessionFile();
  const source = readFileSync(trial.file, 'utf8');
  if (reopened) assert.ok(source.startsWith(sources[0]));
  sources.push(source);
}

mkdirSync(join(root, 'checks'));
let index = 0;
for (const name of scripts) for (const config of ['D', 'C']) {
  const folder = join(root, 'case-' + index);
  seed(join(folder, 'project'));
  const trial = { name, config, folder, frames: [], events: [], sources: [] };
  try {
    await open(trial, false);
    if (name === 'reopen') await open(trial, true);
  } catch (err) {
    console.error('stopped at', name, config, trial.events.map(e => e.type).join(' '));
    throw err;
  }
  const { file: unusedFile, folder: unusedFolder, ...trace } = trial;
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(trace)), { flag: 'wx' });
  index++;
}
console.log(index);
