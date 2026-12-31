// Internal worker, launched only by audit_i15.py with no network permission.
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { capture, constraints, account } from './i15-evidence.mjs';

const cwd = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.ok(process.env.HOME === cwd && process.env.TMPDIR === cwd && process.env.PI_OFFLINE === '1');
const guard = ok => { if (!ok) process.exit(13); };
globalThis.fetch = () => guard(false);
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const { PiExecutor } = await import('../../src/adapters/pi-session.ts');
const { ComputeRuntime } = await import('../../src/runtime/agent-manager.ts');
const { ResourceRegistry } = await import('../../src/resources/registry.ts');
const { TaskEnvelopeTracker } = await import('../../src/runtime/task-envelope.ts');
const { JsonlTraceRecorder } = await import('../../src/telemetry/trace.ts');
const { terminalResponsesUsage, normalizeUsage, hasMeteredTokens } = await import('../../src/telemetry/usage.ts');

const sdk = await ModelRuntime.create({ modelsPath: null, authPath: join(cwd, 'empty'),
  allowModelNetwork: false, refreshOnCreate: false });
const provider = 'local-probe', id = 'shared', resourceId = provider + '/' + id;
const baseUrl = 'https://meter.invalid/v1';
sdk.registerProvider(provider, { api: 'openai-responses', baseUrl, apiKey: 'fixture-only',
  models: [{ name: id, id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000, maxTokens: 1024 }] });
const model = sdk.getPhysicalModel(provider, id);
const resource = { id: resourceId, provider, model: id, harness: 'pi', availability: { state: 'available' },
  quota: { type: 'subscription', confidence: 'unknown' }, capabilities: { contextWindow: 32000,
    maxOutputTokens: 1024, modalities: ['text'], toolCalling: false } };

function stimulus(name) {
  const initial = { id: 'repeated', model: id, status: 'in_progress' };
  const wire = [{ type: 'response.created', response: initial }];
  if (['early', 'cut'].includes(name)) return wire;
  const item = { type: 'message', role: 'assistant', id: 'text', content: [{ type: 'output_text', text: 'delivered' }] };
  wire.push({ type: 'response.output_item.done', output_index: 0, item });
  for (const n of ({ duplicate: [3, 3], forward: [3, 5], backward: [5, 3] }[name] ?? [3])) {
    const status = name === 'failed' ? 'failed' : ['filter', 'length'].includes(name) ? 'incomplete' : 'completed';
    const zero = name === 'zero';
    const usage = { input_tokens: zero ? 0 : 13, output_tokens: zero ? 0 : n,
      input_tokens_details: { cached_tokens: zero ? 0 : name === 'cache' ? 14 : 4, cache_write_tokens: zero ? 0 : 2 },
      output_tokens_details: { reasoning_tokens: zero ? 0 : name === 'reason' ? 8 : 2 },
      total_tokens: zero ? 0 : name === 'total' ? 17 : 13 + n };
    if (name === 'partial') delete usage.output_tokens;
    const response = { ...initial, status, output: [item], usage };
    if (name === 'missing') delete response.usage;
    if (name === 'foreign') response.model = 'other';
    if (name === 'status') response.status = 'in_progress';
    if (name === 'failed') response.error = { code: 'failed', message: 'synthetic failure' };
    if (status === 'incomplete') response.incomplete_details = {
      reason: name === 'length' ? 'max_output_tokens' : 'content_filter' };
    wire.push({ type: 'response.' + status, response });
  }
  if (name === 'after') wire.push({ type: 'error', code: 'late', message: 'synthetic stream error' });
  return wire;
}

async function trial(name, i) {
  const wire = stimulus(name), log = [], observed = [];
  const cancel = new AbortController(), owner = {}, bounded = capture(owner, model, () => true);
  let m, r, receipt, sdkEnd, answer, child, entered = false, attempts = 0;
  const trace = new JsonlTraceRecorder(join(cwd, 'trace-' + i + '.jsonl'));
  const envelope = new TaskEnvelopeTracker({ taskId: 'trial', startedAt: 0, limits: { maxRequests: 1 } });
  const registry = { streamSimple(target, ctx, opts) {
    guard(target === model && !entered && !opts.signal.aborted);
    entered = true;
    log.push('enter');
    const signal = Promise.withResolvers();
    opts.signal.addEventListener('abort', () => { log.push('signal'); signal.resolve(); }, { once: true });
    const stream = sdk.streamSimple(model, ctx, { ...opts, maxRetries: 0, cacheRetention: 'none',
      fetch: async (url, init) => {
        guard(++attempts === 1 && String(url) === baseUrl + '/responses' && init.method === 'POST' &&
          JSON.parse(init.body).model === id && bounded.begin(owner, model));
        log.push('transport');
        return new Response(wire.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
      async onProviderStreamEvent(e, resolved) {
        log.push(e.type);
        observed.push(structuredClone(e));
        guard(bounded.observe(owner, resolved, e));
        r = terminalResponsesUsage(e) ?? r;
        if (name === 'early' || (name === 'cancel' && e.type === 'response.completed')) cancel.abort();
        if (name === 'timeout' && e.type === 'response.completed') await signal.promise;
      } });
    stream.result().then(a => {
      log.push('sdk');
      sdkEnd = { stop: a.stopReason, usage: a.usage, provider: a.provider, model: a.model };
      const u = normalizeUsage(a.usage);
      if (hasMeteredTokens(u)) m = u;
    });
    return stream;
  } };
  const executor = new PiExecutor({ modelRegistry: registry, models: [model], cwd, agentDir: cwd });
  const runtime = new ComputeRuntime({ executor, registry: new ResourceRegistry([structuredClone(resource)]),
    trace, envelope, constraints: { ...constraints }, onChildUsage: (_, usage) => { child = usage; log.push('child'); } });
  runtime.control.initializeController('trial', resourceId);
  try {
    const out = await runtime.consult({ taskId: 'trial', resourceId, prompt: 'fixed', signal: cancel.signal,
      maxTokens: 32, timeoutMs: name === 'timeout' ? 500 : 8000,
      onReceipt: x => { log.push('receipt'); receipt = x; } });
    answer = { delivered: out.summary === 'delivered', span: out.spanId, usage: out.usage };
  } catch (e) { answer = { rejected: e.code ?? e.name }; }
  guard(entered && attempts === 1 && receipt && sdkEnd);
  const accounts = Object.fromEntries(Object.entries({ N: receipt.usage, M: m, R: r,
    B: bounded.close(owner, model) }).map(([key, u]) => [key, account(resourceId, u)]));
  const data = { name, wire, observed, log, attempts, sdkEnd, receipt, answer, child, accounts,
    budget: runtime.budget.snapshot(), envelope: envelope.snapshot(), trace: readFileSync(trace.path, 'utf8') };
  writeFileSync(join(cwd, 'checks', i + '.json.gz'), gzipSync(JSON.stringify(data)), { flag: 'wx' });
}

const names = 'ok cancel timeout early failed length filter after cut missing zero partial total cache reason foreign status duplicate forward backward'.split(' ');
mkdirSync(join(cwd, 'checks'));
for (const [i, name] of names.entries()) await trial(name, i);
console.log(names.length);
