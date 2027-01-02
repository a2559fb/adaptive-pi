// Private process entry, called only by the offline driver. Reuse the K5 worker program and SDK protocol.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { digest, snapshot } from './k4-capture.mjs';
import { loadExtension } from './k5-capture.mjs';
import { active, protocol, save, state } from './k5-script.mjs';
import { base, cfg, init, projects } from './k6-fixture.mjs';
import { lookup } from './k6-bound.mjs';
import { program } from './k6-script.mjs';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null');
assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
function stop(stage) {
  console.error('K6 stopped:', stage);
  process.exit(1);
}
globalThis.fetch = () => stop('global fetch');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { streamSimple } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
const observer = {};
const lookupFile = new URL('../../src/runtime/agent-manager.ts', import.meta.url).href;
let hits = 0;
Object.defineProperty(globalThis, '__k6Lookup', {
  value: (store, ref, target) => lookup(store, ref, target, observer.check),
});
const hooks = registerHooks({ load(url, context, next) {
  const file = next(url, context);
  if (url !== lookupFile) return file;
  const raw = Buffer.from(file.source);
  assert.equal(++hits, 1);
  assert.equal(digest(raw), '30c03e508daed21df1b8a7f1083351d57a029c453a18241e7ed8ad6dd31e1eaa');
  const source = raw.toString().replace('const artifact = this.artifacts?.getArtifact(refId);',
    'const artifact = globalThis.__k6Lookup(this.artifacts, refId, targetResource);');
  assert.ok(source.includes('__k6Lookup'));
  return { ...file, source };
} });
const extension = await loadExtension();
hooks.deregister();
assert.equal(hits, 1);
const { ArtifactStore } = await import('../../src/context/context-pack.ts');
const original = ArtifactStore.prototype.writeTextArtifact;
ArtifactStore.prototype.writeTextArtifact = function (opts) {
  const result = original.call(this, opts);
  assert.ok(!observer.record && result.kind === 'patch');
  observer.record = structuredClone(result);
  return result;
};
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false
});
const provider = 'env-k5', baseUrl = 'https://env-k6.invalid/v1';

function reply(actor, call) {
  const delta = call ? {
    tool_calls: [{
      index: 0, id: call.id, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) }
    }]
  } : { content: 'complete' };
  const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
  { choices: [], usage: { prompt_tokens: 13, completion_tokens: 3, total_tokens: 16 } }];
  const data = chunks.map(chunk => 'data: ' + JSON.stringify({ id: 'local', model: actor, ...chunk }) + '\n\n').join('');
  return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

// The script sees the ordinary tool text as encoded by the installed client. No hand-fired hooks.
async function step(actor, ctx, body) {
  const state = active.get(actor);
  assert.ok(state && !state.done && body.model === actor && state.frames.length < 32);
  const last = body.messages.at(-1), original = ctx.messages.at(-1);
  let receipt;
  if (state.pending) {
    const { id, name } = state.pending;
    assert.ok(last.role === 'tool' && last.tool_call_id === id && original.role === 'toolResult' &&
      original.toolCallId === id && original.toolName === name && original.content.length === 1 &&
      original.content[0].type === 'text' && last.content === original.content[0].text);
    receipt = { text: last.content, error: Boolean(original.isError) };
  } else assert.equal(last.role, 'user');
  if (actor === 'reader') {
    const { guard, file } = observer.check;
    guard?.check();
    if (!state.pending) {
      receipt = typeof last.content === 'string' ? last.content : last.content.map(b => b.text).join('\n');
      state.first = receipt;
    } else {
      if (!file) {
        const address = state.pending.args.path;
        if (guard) guard.result(address, receipt.text);
        const actual = observer.check.inputs.findIndex(item => item.P === address);
        assert.ok(actual >= 0);
        observer.check.seen.push(actual);
      }
      const users = body.messages.filter(m => m.role === 'user');
      assert.equal(users.length, 1);
      const value = users[0].content;
      assert.equal(typeof value === 'string' ? value : value.map(b => b.text).join('\n'), state.first);
    }
  }
  if (actor === 'root' && state.pending?.name === 'inspect_agent') observer.view = JSON.parse(receipt.text);
  const reads = body.messages.filter(m => m.role === 'tool' && state.reads.has(m.tool_call_id));
  state.wire.push(reads.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m.content)) - 2, 0));
  const next = state.script.next(receipt);
  if (actor === 'reader' && !next.done) observer.check.guard?.check();
  const names = body.tools.map(t => t.function.name);
  if (actor === 'worker') assert.deepEqual(names.sort(), ['edit', 'write']);
  if (actor === 'reader') assert.deepEqual(names, ['read']);
  const declaration = JSON.stringify(body.tools);
  const footprint = { hash: digest(declaration), bytes: Buffer.byteLength(declaration) };
  if (state.pending) assert.deepEqual(state.tools, footprint);
  else state.tools = footprint;
  if (!next.done) assert.ok(names.includes(next.value.name));
  state.frames.push(next.done ? 'stop' : next.value.name);
  state.done = next.done;
  state.pending = next.done ? null : { id: state.label + state.frames.length, ...next.value };
  if (state.pending?.name === 'read') state.reads.add(state.pending.id);
  return reply(actor, state.pending);
}
modelRuntime.registerProvider(provider, {
  api: 'openai-completions', apiKey: 'fixture-only', baseUrl,
  streamSimple(model, ctx, options) {
    if (model.provider !== provider || model.baseUrl !== baseUrl || !active.has(model.id)) stop('dispatch');
    let used = false;
    const fetch = async (url, init) => {
      if (String(url) !== baseUrl + '/chat/completions' || used || init.method !== 'POST') stop('transport');
      used = true;
      try { return await step(model.id, ctx, JSON.parse(init.body)); }
      catch (e) {
        const line = e.stack?.split('\n').find(l => l.includes('k6-') && l.includes(' at '));
        stop([index, model.id, active.get(model.id)?.frames, line?.match(/k6-\w+\.mjs:\d+/)?.[0], e.name]);
      }
    };
    return streamSimple(model, ctx, { ...options, fetch });
  },
  models: ['root', 'worker', 'reader'].map(id => ({
    id, name: id, input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsFinishReason: true }
  }))
});

async function open(t, label) {
  const cwd = t.project, sessionManager = SessionManager.create(cwd, join(t.folder, label));
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension]
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, settingsManager, resourceLoader, sessionManager,
    model: modelRuntime.getPhysicalModel(provider, 'root'), thinkingLevel: 'off'
  });
  t.session = sessionManager.getSessionId();
  const current = state(label, program(t));
  active.set('root', current);
  try {
    await session.bindExtensions({ mode: 'print', onError: () => stop('extension') });
    await session.prompt('Local workspace.');
    await session.waitForIdle();
    assert.ok(current.done && session.getLastAssistantText() === 'complete');
    return protocol(current);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    active.delete('root');
  }
}

const phase = process.argv[2];
assert.ok(cfg.phases.includes(phase));
let index = 0;
for (const spec of projects) {
  const folder = join(root, 'a-' + index);
  const project = join(folder, 'project');
  if (phase === 'same') {
    const revision = init(project);
    save(join(folder, 'base.json'), { revision });
    for (let j = 0; j < 3; j++) mkdirSync(join(folder, 'writer-' + j));
  }
  const { revision } = JSON.parse(readFileSync(join(folder, 'base.json')));
  process.env.ADAPTIVE_PI_MODE = spec.layout;
  process.env.ADAPTIVE_PI_RUN_ID = 'a-' + index;
  process.env.ADAPTIVE_PI_TELEMETRY_INDEX = spec.indexed ? '1' : '0';
  const inputs = phase === 'same' ? [] : JSON.parse(readFileSync(join(folder, 'approved.json')));
  process.chdir(project);
  try {
    const runtime = resolveRuntimePaths({ cwd: project });
    assert.ok(runtime.mode === spec.layout && runtime.safe);
    const data = { phase, ...spec, revision, writers: [], probes: [] };
    const authorized = phase === 'same' ? [] : JSON.parse(readFileSync(join(folder, 'jobs.json')));
    const t = { ...spec, inputs, authorized, project, folder, revision, phase, observer, data,
      paths: runtime.paths, projectId: runtime.projectId };
    data.root = await open(t, phase);
    assert.ok(!active.size && !observer.check && !observer.record);
    data.parent = snapshot(project, { ...base, [inputs[0].E]: cfg.collision }, true);
    save(join(folder, phase + '.json'), data);
  } finally { process.chdir(root); }
  index++;
}
console.log(index);
