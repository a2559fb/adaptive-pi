// Offline control only. This is neither an endpoint probe nor the private online launcher.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dir = process.cwd();
assert.ok(process.permission?.has('net') === false && process.env.HOME === dir && process.env.TMPDIR === dir &&
  process.env.PI_OFFLINE === '1');
const guard = ok => { if (!ok) process.exit(13); };
globalThis.fetch = () => guard(false);
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const sdk = await ModelRuntime.create({ authPath: join(dir, 'empty'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
const provider = 'local-probe', id = 'Kimi-K3.1-Pro', baseUrl = 'https://stops.invalid/v1';
sdk.registerProvider(provider, { api: 'openai-responses', baseUrl, apiKey: 'fixture-only', models: [{ name: id, id,
  reasoning: true, input: ['text'], contextWindow: 32000, maxTokens: 1024,
  cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } }] });
const model = sdk.getPhysicalModel(provider, id);

function context() {
  return { systemPrompt: 'Return the requested configuration as a JSON object with one string field named policy and no other fields.',
    messages: [
      { role: 'user', timestamp: 0, content: 'Restore the Orbit v2 packing configuration. Scale each positive integer by 1/10, then round to the nearest integer. policy is even (ties to even) or up (ties upward). Keep compatibility with the deployed v2 exporter. Current test: 37 -> 4.' },
      { role: 'assistant', provider, model: id, api: model.api, timestamp: 0, stopReason: 'toolUse', usage: { totalTokens: 0 },
        content: [{ type: 'toolCall', name: 'project_history', id: 'call_history', arguments: {} }] },
      { role: 'toolResult', toolCallId: 'call_history', toolName: 'project_history', isError: false, timestamp: 0,
        content: [{ type: 'text', text: '[]' }] },
    ] };
}

function fixture(name) {
  if (['400', '503'].includes(name)) return new Response('{}', { status: Number(name) });
  const status = name === 'failed' ? 'failed' : 'completed';
  const usage = { input_tokens: name === 'negative' ? -1 : 10, output_tokens: 4, total_tokens: name === 'sum' ? 15 : 14,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 1 } };
  const item = { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: '{"policy":"even"}' }] };
  const response = { status, model: name === 'identity' ? 'different' : id, output: [item], ...(name !== 'missing' && { usage }) };
  const events = [{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.'+status, response }];
  const raw = name === 'empty' ? '' : name === 'parse' ? 'data: {not-json\n\n' :
    events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  return new Response(raw + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

// Same order of the relevant stop guards as B. The observer keeps only finite categories.
async function trial(name) {
  const t = { name, attempts: 0, events: [], terminal: 'none', same: null, counters: 'none' };
  let accepted, fault = false;
  const stream = sdk.streamSimple(model, context(), { maxTokens: 768, reasoning: 'low', cacheRetention: 'none', maxRetries: 0,
    async fetch(url, init) {
      guard(++t.attempts === 1 && init.method === 'POST' && String(url) === baseUrl + '/responses');
      t.shape = { bytes: Buffer.byteLength(init.body), hash: createHash('sha256').update(init.body).digest('hex') };
      guard(t.shape.hash === 'e9d7694489ab5fb41c17062f886f5a5c2e18330608cf5bb948f6a7a1716ce3fb');
      const result = fixture(name);
      t.http = result.status;
      t.phase = 'response';
      return result;
    },
    onProviderStreamEvent(e, resolved) {
      guard(resolved.provider === provider && resolved.id === id &&
        ['response.output_item.done', 'response.completed', 'response.failed'].includes(e.type));
      t.events.push(e.type);
      if (e.type === 'response.output_item.done') return;
      const r = e.response, u = r.usage;
      t.terminal = e.type.slice('response.'.length);
      t.same = r.model === id;
      const counts = u && [u.input_tokens, u.output_tokens, u.input_tokens_details.cached_tokens,
        u.input_tokens_details.cache_write_tokens, u.total_tokens, u.output_tokens_details.reasoning_tokens];
      t.counters = !counts ? 'missing' : !counts.every(n => Number.isSafeInteger(n) && n >= 0) ? 'invalid'
        : counts[0]+counts[1] === counts[4] ? 'valid' : 'inconsistent';
      if (accepted || !t.same || e.type !== 'response.'+r.status || r.status !== 'completed' ||
          !counts || t.counters === 'invalid') {
        fault = true;
        throw Error('stop');
      }
      accepted = counts;
    } });
  const a = await stream.result();
  guard(t.attempts === 1 && t.phase === 'response');
  t.sdk = a.stopReason;
  if (fault || t.http !== 200 || !accepted || a.provider !== provider || a.model !== id) return t;
  t.phase = 'settle';
  const [input, output, read, write, total, reasoning] = accepted;
  if (input+output !== total || total <= 0 || input > 4096 || output > 768 || read+write > input || reasoning > output) return t;
  const u = a.usage;
  assert.deepEqual([u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens, u.reasoning], accepted);
  guard(a.stopReason === 'stop' && !u.cost.totalFromProvider && Math.abs(u.cost.total*1e6-60) < 0.0001);
  t.phase = 'complete';
  return t;
}

mkdirSync(join(dir, 'checks'));
const names = ['400', '503', 'empty', 'parse', 'failed', 'identity', 'missing', 'negative', 'sum', 'ok'];
for (const [i, name] of names.entries()) {
  // Discard the client's raw parse diagnostic in this isolated, serial fixture only.
  const prior = console.error;
  if (name === 'parse') console.error = () => {};
  const result = await trial(name).finally(() => { console.error = prior; });
  writeFileSync(join(dir, 'checks', i+'.json.gz'), gzipSync(JSON.stringify(result)), { flag: 'wx' });
}
console.log(names.length);
