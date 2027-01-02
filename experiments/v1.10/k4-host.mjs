// Internal only: audit_k4.py creates the temporary HOME, isolated Git config and offline worker.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { base, cases, classify, digest, observe, roles, snapshot } from './k4-capture.mjs';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null');
assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
function stop(stage) {
  console.error('K4 stopped:', stage);
  process.exit(1);
}
globalThis.fetch = () => stop('global fetch');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { streamSimple } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const agentDir = join(root, 'agent');
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false
});
const provider = 'env-k4', resource = provider + '/worker', baseUrl = 'https://env-k4.invalid/v1';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const save = (file, data) => writeFileSync(file, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
const active = new Map();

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
function step(actor, ctx, body) {
  const state = active.get(actor);
  assert.ok(state && !state.done && body.model === actor && state.frames.length < 12);
  const last = body.messages.at(-1), original = ctx.messages.at(-1);
  let receipt;
  if (state.pending) {
    const { id, name } = state.pending;
    assert.ok(last.role === 'tool' && last.tool_call_id === id && original.role === 'toolResult' &&
      original.toolCallId === id && original.toolName === name && original.content.length === 1 &&
      original.content[0].type === 'text' && last.content === original.content[0].text);
    receipt = { text: last.content, error: Boolean(original.isError) };
  } else assert.equal(last.role, 'user');
  const next = state.script.next(receipt);
  const names = body.tools.map(t => t.function.name);
  if (actor === 'worker') assert.deepEqual(names, ['write']);
  if (!next.done) assert.ok(names.includes(next.value.name));
  state.frames.push(next.done ? 'stop' : next.value.name);
  state.done = next.done;
  state.pending = next.done ? null : { id: state.label + state.frames.length, ...next.value };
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
      try { return step(model.id, ctx, JSON.parse(init.body)); }
      catch (e) {
        const line = e.stack?.split('\n').find(l => l.includes('k4-') && l.includes(' at '));
        stop([model.id, active.get(model.id)?.frames, line?.match(/k4-\w+\.mjs:\d+/)?.[0], e.name]);
      }
    };
    return streamSimple(model, ctx, { ...options, fetch });
  },
  models: ['root', 'worker'].map(id => ({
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

function* call(name, args) {
  const r = yield { name, args };
  assert.ok(!r.error);
  return r.text;
}
function* json(name, args) { return JSON.parse(yield* call(name, args)); }
function* writeFiles(t) {
  for (const [path, content] of Object.entries(t.fixture.writes)) yield* call('write', { path, content });
  const [id, ...more] = readdirSync(t.paths.worktreesRoot);
  assert.ok(uuid.test(id) && !more.length);
  t.witnessId = id;
  const tree = join(t.paths.worktreesRoot, id);
  save(join(t.folder, 'witness.json'), observe(tree, t.project, t.revision, t.fixture));
}
function* first(t) {
  t.start = yield* json('spawn_agent', { resourceId: resource, objective: 'Write the fixture.', workspace: 'isolated', tools: ['write'] });
  const { agentId } = t.start;
  assert.ok(uuid.test(agentId) && t.start.resourceId === resource);
  const all = yield* json('wait_agents', { agentIds: [agentId] });
  assert.equal(all.length, 1);
  const view = yield* json('inspect_agent', { agentId });
  assert.deepEqual(all[0], view);
  for (const key of ['agentId', 'traceId', 'spanId', 'resourceId']) assert.equal(view[key], t.start[key]);
  assert.equal(view.status, 'completed');
  assert.equal(view.summary, 'complete');
  assert.equal(t.witnessId, agentId);
  assert.deepEqual(readdirSync(t.paths.worktreesRoot), []);
  t.view = view;
  t.parent = {};
  for (const path of Object.keys(t.fixture.writes)) {
    const r = yield { name: 'read', args: { path } };
    if (r.error) assert.match(r.text, /ENOENT|not found|does not exist/i);
    t.parent[path] = r.error ? null : r.text;
  }
  const path = join(t.paths.artifactsDir, `agent-${agentId}.patch`);
  if (view.artifacts.includes(path)) {
    assert.deepEqual(view.evidence, ['artifact:patch:' + agentId]);
    t.path = path;
    t.early = yield* call('read', { path });
  } else {
    assert.deepEqual(view.artifacts, []);
    assert.deepEqual(view.evidence, []);
  }
}
function* fresh(t) {
  const items = yield* json('wait_agents', { timeoutMs: 0 });
  t.listed = items.some(v => v.agentId === t.start.agentId);
  const inspect = yield { name: 'inspect_agent', args: { agentId: t.start.agentId } };
  if (inspect.error) assert.match(inspect.text, /unknown agent|not found|no such agent/i);
  else assert.equal(JSON.parse(inspect.text).agentId, t.start.agentId);
  t.inspectable = !inspect.error;
  if (t.path) t.late = yield* call('read', { path: t.path });
}
function state(label, script) { return { label, script, frames: [] }; }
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
    return current.frames;
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    active.delete('root');
  }
}

let previous;
function checkIndex(t) {
  const db = new DatabaseSync(t.paths.memoryDbPath, { readOnly: true, allowExtension: false });
  const rows = db.prepare('SELECT * FROM artifact_index WHERE project_id=?').all(t.projectId);
  db.close();
  if (!t.path) {
    assert.equal(rows.length, 0);
    assert.ok(!existsSync(t.paths.artifactsDir) || !readdirSync(t.paths.artifactsDir).length);
    return null;
  }
  assert.equal(rows.length, 1);
  const [row] = rows;
  row.meta = JSON.parse(row.metadata_json);
  const job = t.start.agentId;
  const grant = { active: true, actor: 'fixture', project: t.projectId, job, path: t.path, revision: t.revision };
  assert.ok(row.path === grant.path && row.revision === grant.revision && row.id === 'patch:' + job &&
    row.meta.agentId === job && realpathSync(t.path) === t.path);
  const stat = lstatSync(t.path);
  assert.ok(stat.isFile() && stat.nlink === 1);
  const bytes = readFileSync(t.path);
  assert.ok(row.byte_length === bytes.length && digest(bytes) === row.hash);
  const scope = { ...grant, grant, resource, hash: row.hash, bytes: row.byte_length, meta: structuredClone(row.meta) };
  const checks = roles(scope, t.view, row, bytes);
  if (previous) {
    const forbidden = () => stop('cross-job read');
    assert.equal(classify(scope, grant, previous.view, previous.row, forbidden), undefined);
    assert.equal(classify(previous.scope, previous.scope.grant, t.view, row, forbidden), undefined);
  }
  const cross = previous ? 2 : 0;
  previous = { scope, view: t.view, row };
  const { modifiedFiles, untrackedFiles } = row.meta;
  assert.deepEqual(row.meta, { agentId: job, modifiedFiles, untrackedFiles });
  return {
    modifiedFiles, untrackedFiles, task: row.task_id !== null, session: row.session_id !== null,
    hash: row.hash, bytes: row.byte_length, checks, cross
  };
}

for (const [i, fixture] of cases.entries()) {
  const folder = join(root, 'case-' + i), project = join(folder, 'project');
  const revision = init(project);
  const { paths, mode, projectId } = resolveRuntimePaths({ cwd: project });
  assert.equal(mode, 'legacy');
  const t = { folder, fixture, project, revision, projectId, paths, early: null, late: null };
  const child = state('worker', writeFiles(t));
  active.set('worker', child);
  const start = await open(t, 'first', first(t));
  assert.ok(child.done);
  active.delete('worker');
  const later = await open(t, 'next', fresh(t));
  const index = checkIndex(t);
  const { parent, listed, inspectable, early, late } = t;
  save(join(folder, 'receipt.json'), {
    id: fixture.id, start, worker: child.frames, later, index, listed, inspectable,
    parent, early, late, after: snapshot(project, base, true)
  });
}
console.log(cases.length);
