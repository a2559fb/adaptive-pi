// This process owns exactly one disposable workspace. Only this child exits at
// the designated boundary. No external pid, shell, signals or live provider.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, prefix, stop] = process.argv.slice(2);
assert.ok(['off', 'indexed'].includes(mode) && ['fresh', 'seeded'].includes(prefix));
assert.ok(['before', 'user_end', 'stream', 'abort', 'complete'].includes(stop));
const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
if (mode === 'indexed') process.env.ADAPTIVE_PI_JOURNAL_MODE = mode;
const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { default: extension } = await import('../../src/extension.ts');
const { resolveRuntimePaths } = await import('../../src/runtime/paths.ts');
const { user, answer } = await import('./i5-tree.mjs');
const cwd = join(root, 'project'), dir = join(root, 'sessions'), agentDir = join(root, 'agent');
mkdirSync(cwd);
execFileSync('git', ['init', '-q'], { cwd });
let manager = SessionManager.create(cwd, dir);
if (prefix === 'seeded') {
  manager.appendMessage(user('opening'));
  manager.appendMessage(answer('ready'));
  manager = SessionManager.open(manager.getSessionFile(), dir, cwd);
}
const { projectId, mode: layout } = resolveRuntimePaths({ cwd, runId: 'probe', env: process.env });
assert.equal(layout, 'legacy');
// This locator never contains the pending user text, tool output or journal data.
writeFileSync('locator.json', JSON.stringify({ file: manager.getSessionFile(), session: manager.getSessionId(), projectId }), { flag: 'wx' });
const marker = 'opalharbor';
const faults = [], seen = [];
function boundary(stage) {
  seen.push(stage);
  assert.equal(faults.length, 0);
  if (stage === stop) {
    writeFileSync('boundary.json', JSON.stringify(seen), { flag: 'wx' });
    if (!['complete', 'abort'].includes(stop)) process.exit(0);
  }
}
function observer(pi) {
  pi.on('before_agent_start', () => boundary('before'));
  pi.on('message_end', event => { if (event.message.role === 'user') boundary('user_end'); });
}
const provider = 'envfixture', api = 'envfixture-script';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const started = Promise.withResolvers();
let cancelled = false;
function streamSimple(model, ctx, options) {
  assert.equal(model.provider, provider);
  assert.equal(ctx.messages.at(-1).role, 'user');
  boundary('stream');
  const stream = createAssistantMessageEventStream();
  const partial = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), usage, content: [], stopReason: 'stop' };
  stream.push({ type: 'start', partial });
  if (stop === 'abort') {
    assert.ok(options.signal && !options.signal.aborted);
    options.signal.addEventListener('abort', () => {
      cancelled = true;
      stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted', errorMessage: 'aborted' } });
      stream.end();
    }, { once: true });
  } else {
    assert.equal(stop, 'complete');
    stream.push({ type: 'done', reason: 'stop', message: { ...partial, content: [{ type: 'text', text: 'complete' }] } });
    stream.end();
  }
  started.resolve();
  return stream;
}
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
  refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
  models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
  noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension, observer] });
await resourceLoader.reload();
const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
  sessionManager: manager, model: modelRuntime.getModel(provider, 'root') });
try {
  await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
  const pending = session.prompt(marker);
  if (stop === 'abort') {
    await Promise.race([started.promise, pending.then(() => { throw new Error('stream finished before abort'); })]);
    await session.abort();
    assert.ok(cancelled);
  }
  await pending;
  if (faults.length) throw faults[0];
  if (stop === 'complete') assert.equal(session.getLastAssistantText(), 'complete');
  boundary(stop);
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}
