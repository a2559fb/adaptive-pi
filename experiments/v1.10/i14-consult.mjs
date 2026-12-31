// Internal offline worker. The slot number lives only in the calling fixture;
// no task, trace or slot tags are inserted in the provider's messages.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
const { ComputeRuntime } = await import('../../src/runtime/agent-manager.ts');
const { PiExecutor } = await import('../../src/adapters/pi-session.ts');
const { ResourceRegistry } = await import('../../src/resources/registry.ts');
const { TaskEnvelopeTracker } = await import('../../src/runtime/task-envelope.ts');
const { JsonlTraceRecorder, summarizeTrace } = await import('../../src/telemetry/trace.ts');
const { normalizeUsage } = await import('../../src/telemetry/usage.ts');
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const sdk = await ModelRuntime.create({ modelsPath: null, authPath: join(root, 'empty.json'),
  allowModelNetwork: false, refreshOnCreate: false });
const resources = ['left', 'right'].map(provider => ({ id: `${provider}/same`, provider, model: 'same', harness: 'pi',
  capabilities: { contextWindow: 32000, maxOutputTokens: 1000, modalities: ['text'], toolCalling: false },
  availability: { state: 'available' }, quota: { type: 'subscription', confidence: 'unknown' } }));
const [A, B] = resources.map(r => r.id);
const taskId = 'local', prompt = 'fixed question';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const signals = new WeakMap();
for (const { provider } of resources) {
  sdk.registerProvider(provider, { api: 'local-only', baseUrl: 'https://example.invalid', apiKey: 'fixture-only',
    models: [{ name: 'same', id: 'same', input: ['text'], reasoning: false, cost, contextWindow: 32000, maxTokens: 1000 }],
    async streamSimple(model, ctx, options) {
      const slot = signals.get(options.signal);
      assert.equal(slot.resource, `${model.provider}/${model.id}`);
      assert.deepEqual(ctx.messages.filter(m => m.role !== 'system').map(m => m.content), [prompt]);
      const { error, usage } = await slot.respond();
      const answer = { role: 'assistant', model: model.id, api: model.api, provider, responseId: 'same',
        content: error ? [] : [{ type: 'text', text: 'same' }], timestamp: Date.now(), usage,
        stopReason: error ? 'error' : 'stop', ...(error && { errorMessage: 'synthetic failure' }) };
      const stream = createAssistantMessageEventStream();
      stream.push(error ? { type: 'error', reason: 'error', error: answer } : { type: 'done', reason: 'stop', message: answer });
      stream.end();
      return stream;
    },
  });
}
const pi = new PiExecutor({ modelRegistry: sdk, cwd: root, agentDir: root,
  models: resources.map(r => sdk.getPhysicalModel(r.provider, r.model)) });

async function trial(index, name, arm, change, other) {
  const dir = join(root, `case-${index}`);
  mkdirSync(dir);
  const trace = new JsonlTraceRecorder(join(dir, 'trace.jsonl'));
  const envelope = new TaskEnvelopeTracker({ taskId, startedAt: 0, limits: { maxConcurrency: name === 'limit' ? 1 : 2, maxRequests: 2 } });
  const events = [];
  const log = (type, data = {}) => { events.push(structuredClone({ type, ...data })); };
  let invoking;
  const executor = { async consult(input) {
    assert.ok(invoking && input.prompt === prompt && !('onReceipt' in input) && !('parentSpanId' in input));
    const slot = invoking;
    assert.equal(input.resource.id, slot.resource);
    log('enter', { n: slot.n, resource: slot.resource, control: control() });
    signals.set(input.signal, slot);
    input.signal.addEventListener('abort', () => {
      log('signal', { n: slot.n });
      slot.stopped.resolve();
    }, { once: true });
    if (arm === 'K') return pi.consult(input);
    const { error, usage } = await slot.respond();
    if (error) throw new Error('synthetic failure');
    return { summary: 'same', usage: normalizeUsage(usage) };
  } };
  const runtime = new ComputeRuntime({ executor, trace, envelope, registry: new ResourceRegistry(structuredClone(resources)),
    constraints: { maxConcurrency: 2, maxRequests: 2, maxAgents: 1, maxRecursion: 0, defaultTimeoutMs: 10000 },
    onChildUsage: (resource, usage, kind) => log('child', { resource: resource.id, usage, kind }) });
  runtime.control.initializeController(taskId, A);
  const control = () => {
    const c = runtime.getControlState(taskId);
    return [c.activeControllerId, c.controlVersion];
  };
  const snapshot = () => ({ budget: runtime.budget.snapshot(), envelope: envelope.snapshot() });
  function start(n) {
    const resource = !n || !other ? A : B;
    const controller = new AbortController();
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), stopped = Promise.withResolvers();
    const slot = { resource, n, controller, release, stopped, entered, async respond() {
      log('ready', { n });
      entered.resolve();
      await release.promise;
      const error = !n && ['error', 'retry'].includes(name);
      const zero = !n && name === 'zero';
      const output = zero ? 0 : n && name !== 'equal' ? 5 : 3;
      const usage = { input: zero ? 0 : 7, output, cacheRead: zero ? 0 : 4, cacheWrite: zero ? 0 : 2,
        totalTokens: zero ? 0 : 13 + output, cost: { ...cost, total: 0 } };
      log('bottom', { n, error, ...(!error || arm === 'K' ? { usage } : {}) });
      return { error, usage };
    } };
    if (!n && name === 'pre') controller.abort();
    log('intent', { n, resource, control: control() });
    invoking = slot;
    const done = runtime.consult({ taskId, resourceId: resource, prompt, signal: controller.signal,
      timeoutMs: !n && name === 'timeout' ? 200 : 10000, parentSpanId: 'one-parent', maxTokens: 20,
      onReceipt: receipt => log('receipt', { n, receipt, control: control(), ...snapshot() }) });
    invoking = undefined;
    slot.done = done.then(r => {
      assert.equal(r.summary, 'same');
      log('success', { n, span: r.spanId, trace: r.traceId, usage: r.usage });
    }, e => log('reject', { n, code: e.code ?? e.name }));
    return slot;
  }
  const finish = async slot => { slot.release.resolve(); await slot.done; };
  const first = start(0);
  if (name === 'pre') await first.done;
  else await first.entered.promise;
  if (name === 'cancel') first.controller.abort();
  if (['cancel', 'timeout'].includes(name)) await first.stopped.promise;
  if (name === 'retry') await finish(first);
  if (change) await runtime.handoff({ taskId, objective: 'transfer', targetResourceId: B, expectedControlVersion: 1 });
  const second = start(1);
  if (name === 'limit') await second.done;
  else await second.entered.promise;
  log('overlap', snapshot());
  if (name === 'ordered' || name === 'limit') await finish(first);
  if (name !== 'limit') await finish(second);
  if (!['pre', 'retry', 'ordered', 'limit'].includes(name)) await finish(first);
  log('end', { control: control(), ...snapshot() });
  const lines = trace.read();
  const stats = xs => Object.fromEntries(summarizeTrace(xs));
  const data = { name, arm, change, other, events, trace: readFileSync(trace.path, 'utf8'),
    summary: stats(lines), replay: stats([...lines, ...lines]) };
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify(data)), { flag: 'wx' });
}
mkdirSync(join(root, 'checks'));
const guard = setTimeout(() => { throw Error('unfinished script'); }, 45000);
let index = 0;
for (const name of ['ordered', 'reverse', 'equal', 'cancel', 'timeout', 'error', 'retry', 'zero', 'pre', 'limit']) {
  for (const change of [false, true]) for (const other of [false, true]) {
    for (const arm of 'JK') await trial(index++, name, arm, change, other);
  }
}
clearTimeout(guard);
console.log(index);
