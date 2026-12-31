// Internal only: audit_i13.py sets up the isolated local SDK process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
// Some provider and extension errors become normal assistant messages. These
// safety checks must instead stop the entire worker, including on a retry.
function check(ok, why) {
  if (!ok) { console.error(why); process.exit(1); }
}
globalThis.fetch = () => check(false, 'unexpected global fetch');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { summarizeTrace } = await import('../../src/telemetry/trace.ts');
const { books, key } = await import('./i13-books.mjs');
const { bare, codes, scripts, stimulus, url, virtual } = await import('./i13-local.mjs');
const agentDir = join(root, 'observer');
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
let current;
for (const provider of Object.values(codes)) {
  runtime.registerProvider(provider, { api: 'openai-completions', apiKey: 'fixture-only', baseUrl: url(provider),
    streamSimple(...args) { return current.respond(provider, ...args); },
    models: [{ id: bare, name: bare, input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsFinishReason: true } }] });
}
const get = provider => runtime.getPhysicalModel(provider, bare);

async function trial(index, name, selection, mode) {
  const folder = join(root, 'case-' + index), cwd = join(folder, 'project');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'source.txt'), 'thistle', { flag: 'wx' });
  const { paths } = resolveRuntimePaths({ cwd, runId: 'seed', env: process.env });
  const manager = SessionManager.create(cwd, join(folder, 'sessions'));
  const events = [];
  const log = (type, data = {}) => { events.push({ type, ...data }); };
  current = stimulus(name, selection, log, check);
  runtime.registerVirtualModel({ ...virtual, route() { check(false, 'unbound router'); } });
  const model = selection === 'P' ? get(codes.A) : runtime.getModel(virtual.provider, virtual.id);
  const shadow = mode === 'W' ? books(manager.getSessionId(), key(model)) : undefined;
  let session, cancelling, read = false;
  const inspect = pi => {
    pi.registerVirtualModel({ ...virtual, route(req, ctx) {
      check(ctx.sessionManager === manager && req.reason !== 'direct', 'wrong route origin');
      log('route', { reason: req.reason, selected: key(ctx.model) });
      return { model: get(current.route()), thinkingLevel: 'off' };
    } });
    pi.on('context', (_, ctx) => { log('context', { selected: key(ctx.model) }); });
    pi.on('before_provider_headers', (_, ctx) => {
      const selected = key(ctx.model), previous = session.routedModel?.model;
      const last = previous && key(previous);
      log('headers', { selected, last });
      shadow?.headers(selected, last);
    });
    pi.on('before_provider_request', (e, ctx) => {
      log('payload', { selected: key(ctx.model), model: e.payload.model });
    });
    pi.on('after_provider_response', (e, ctx) => {
      log('response', { selected: key(ctx.model), status: e.status });
    });
    pi.on('provider_stream_event', (e, ctx) => {
      log('stream', { selected: key(ctx.model), actual: `${e.provider}/${e.model}`, api: e.api,
        usage: e.data.usage, finish: e.data.choices[0]?.finish_reason });
      shadow?.stream(e);
      if (name === 'abort' && !cancelling && e.data.choices[0]?.delta?.content) {
        log('abort');
        cancelling = session.abort(); // waits for idle, so await only after the current callback
      }
    });
    pi.on('message_end', (e, ctx) => {
      const msg = e.message;
      if (msg.role !== 'assistant') return;
      log('reply', { selected: key(ctx.model), actual: `${msg.provider}/${msg.model}`, stop: msg.stopReason,
        usage: msg.usage && structuredClone(msg.usage) });
      shadow?.reply(msg);
    });
    pi.on('tool_call', e => {
      check(!read && name === 'read' && e.toolName === 'read' && e.input.path === 'source.txt' &&
        Object.keys(e.input).length === 1 && e.toolCallId === 'local-call', 'unexpected action');
      read = true;
      log('tool', { id: e.toolCallId });
    });
    pi.on('turn_end', e => { log('turn', { entry: e.messageEntryId, results: e.toolResultEntryIds }); });
    for (const type of ['agent_before_settle', 'agent_settled']) {
      pi.on(type, e => { log(type, { outcome: e.outcome }); shadow?.close('settled'); });
    }
  };
  const settingsManager = SettingsManager.inMemory({ retry: current.retry, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, inspect] });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime,
    sessionManager: manager, model, thinkingLevel: 'off' }));
  const original = session.agent.streamFunction;
  if (shadow) {
    const prepare = session.agent.prepareRequest;
    session.agent.prepareRequest = async function (...args) {
      const result = await prepare.apply(this, args);
      log('prepared', { target: key(result.model) });
      shadow.prepare(result.model);
      return result;
    };
  }
  const off = session.subscribe(e => {
    if (e.type === 'auto_retry_start' || e.type === 'auto_retry_end') {
      log(e.type, { attempt: e.attempt, success: e.success });
    }
  });
  try {
    await session.bindExtensions({ mode: 'print', onError: () => check(false, 'extension error') });
    for (let n = 0; n < (name === 'again' ? 2 : 1); n++) await session.prompt('single request');
    await cancelling;
    await session.waitForIdle();
    assert.equal(session.agent.streamFunction, original);
    assert.equal(Boolean(cancelling), name === 'abort');
    assert.equal(read, name === 'read');
  } finally {
    off();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    shadow?.close('shutdown');
    session.dispose();
    current = undefined;
  }
  const source = readFileSync(manager.getSessionFile(), 'utf8');
  const trace = existsSync(paths.tracePath) ? readFileSync(paths.tracePath, 'utf8') : '';
  const summary = Object.fromEntries(summarizeTrace(trace.split('\n').filter(Boolean).map(s => JSON.parse(s))));
  const record = { name, selection, mode, events, source, trace, summary, shadow: shadow?.result() };
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(record)), { flag: 'wx' });
}
mkdirSync(join(root, 'checks'));
let i = 0;
for (const name of [...scripts, 'noRoute']) {
  const choices = name === 'noRoute' ? ['V'] : ['P', 'VA', 'VB'];
  if (scripts.slice(-4).includes(name)) choices.push('VX');
  for (const selection of choices) for (const mode of 'NW') await trial(i++, name, selection, mode);
}
console.log(i);
