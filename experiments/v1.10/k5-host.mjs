// Internal only: audit_k5.py creates the temporary HOME, isolated Git config and offline worker.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { digest, snapshot } from './k4-capture.mjs';
import { loadExtension } from './k5-capture.mjs';
import { active, base, protocol, save, schedule, script, state } from './k5-script.mjs';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null');
assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
function stop(stage) {
  console.error('K5 stopped:', stage);
  process.exit(1);
}
globalThis.fetch = () => stop('global fetch');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { streamSimple } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
const extension = await loadExtension();
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false
});
const provider = 'env-k5', baseUrl = 'https://env-k5.invalid/v1';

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
async function step(actor, ctx, body, signal) {
  const state = active.get(actor);
  assert.ok(state && !state.done && body.model === actor && state.frames.length < 18);
  const last = body.messages.at(-1), original = ctx.messages.at(-1);
  let receipt;
  if (state.pending) {
    const { id, name } = state.pending;
    assert.ok(last.role === 'tool' && last.tool_call_id === id && original.role === 'toolResult' &&
      original.toolCallId === id && original.toolName === name && original.content.length === 1 &&
      original.content[0].type === 'text' && last.content === original.content[0].text);
    receipt = { text: last.content, error: Boolean(original.isError) };
  } else assert.equal(last.role, 'user');
  if (actor === 'root' && state.pending?.name === 'spawn_agent') {
    const barrier = active.get('worker')?.barrier;
    if (barrier) await barrier.promise;
  }
  if (!state.pending && actor === 'reader') {
    receipt = typeof last.content === 'string' ? last.content : last.content.map(b => b.text).join('\n');
  }
  // Measure only actual read results in the payload, including repeated earlier calls.
  const reads = body.messages.filter(m => m.role === 'tool' && state.reads.has(m.tool_call_id));
  state.wire.push(reads.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m.content)) - 2, 0));
  if (actor === 'root' && ['wait_agents', 'inspect_agent'].includes(state.pending?.name)) {
    const id = schedule[index].id;
    if (['fault', 'revoke', 'ignored'].includes(id)) {
      const views = [JSON.parse(receipt.text)].flat();
      assert.ok(views.length === 1 && !views[0].artifacts.length && !views[0].evidence.length);
      assert.ok(!/scratch\/|excluded=|only\/|rate=/.test(receipt.text));
    }
  }
  const next = state.script.next(receipt);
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
  if (next.done && state.barrier) {
    state.frames[state.frames.length - 1] = 'hold';
    assert.ok(signal && !signal.aborted);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        state.aborted = true;
        reject(new DOMException('cancelled', 'AbortError'));
      }, { once: true });
      state.barrier.resolve();
    });
  }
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
      try { return await step(model.id, ctx, JSON.parse(init.body), init.signal); }
      catch (e) {
        if (e.name === 'AbortError' && model.id === 'worker' && active.get('worker')?.aborted) throw e;
        const line = e.stack?.split('\n').find(l => l.includes('k5-') && l.includes(' at '));
        stop([index, model.id, active.get(model.id)?.frames, line?.match(/k5-\w+\.mjs:\d+/)?.[0], e.name]);
      }
    };
    return streamSimple(model, ctx, { ...options, fetch });
  },
  models: ['root', 'worker', 'reader'].map(id => ({
    id, name: id, input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsFinishReason: true }
  }))
});

function init(project) {
  mkdirSync(project, { recursive: true });
  const git = (...args) => execFileSync('git', args, {
    cwd: project, stdio: 'pipe', encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
  });
  git('init', '-q', '-b', 'main');
  for (const [name, value] of Object.entries(base)) {
    const path = join(project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, { flag: 'wx' });
  }
  git('add', '--', ...Object.keys(base));
  git('-c', 'user.email=fixture', '-c', 'user.name=script', 'commit', '-q', '-m', 'base');
  return git('rev-parse', 'HEAD').trimEnd();
}

async function open(t, label, script) {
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
  const current = state(label, script);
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

function oldRegistration(t) {
  const db = new DatabaseSync(t.paths.memoryDbPath, { readOnly: true, allowExtension: false });
  try {
    const row = db.prepare('SELECT * FROM artifact_index WHERE id=? AND project_id=?').get(t.prior.id, t.projectId);
    assert.ok(row && row.path === t.prior.path && row.revision === t.revision && row.kind === 'patch');
    const bytes = readFileSync(row.path);
    assert.ok(row.hash === digest(bytes) && row.byte_length === bytes.length);
    return row;
  } finally { db.close(); }
}

let index = 0;
for (const fixture of schedule) {
  const folder = join(root, 'case-' + index);
  const project = join(folder, 'project');
  const revision = init(project);
  const { layout, id, arm } = fixture;
  process.env.ADAPTIVE_PI_MODE = layout;
  process.env.ADAPTIVE_PI_RUN_ID = 'case-' + index;
  const data = { id, arm, layout, revision, roots: {}, probes: [], pages: [] };
  const t = { project, folder, revision, data, fixture };
  process.chdir(project);
  try {
    const runtime = resolveRuntimePaths({ cwd: project });
    assert.ok(runtime.mode === layout && runtime.safe);
    t.paths = runtime.paths;
    t.projectId = runtime.projectId;
    for (const stage of (id === 'refs' ? ['prior', 'main', 'fresh'] : ['main', 'fresh'])) {
      data.roots[stage] = await open(t, stage, script(t, stage));
      assert.equal(active.size, 0);
      if (stage === 'prior') t.earlier = oldRegistration(t);
      else if (id === 'refs') {
        assert.deepEqual(oldRegistration(t), t.earlier);
        data.oldChecks = (data.oldChecks ?? 0) + 1;
      }
    }
    data.parent = snapshot(project, base, true);
    save(join(folder, 'result.json'), data);
  } finally {
    process.chdir(root);
  }
  index++;
}
console.log(index);
