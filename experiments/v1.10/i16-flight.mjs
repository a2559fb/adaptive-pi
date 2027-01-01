// A bounded transaction with injected transport and append-only evidence sink.
// Neither transport nor scheduler is supplied by the project read interface.
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';

const safe = n => Number.isSafeInteger(n) && n >= 0;
const kinds = ['response.completed', 'response.incomplete', 'response.failed'];
const stops = ['stop', 'toolUse', 'length', 'aborted', 'error'];
export const maxMicroUsd = 13312;

export function terminal(e) {
  const r = e.response, u = r?.usage;
  const raw = [u?.input_tokens, u?.output_tokens, u?.input_tokens_details?.cached_tokens,
    u?.input_tokens_details?.cache_write_tokens, u?.total_tokens, u?.output_tokens_details?.reasoning_tokens];
  const vector = raw.map(x => safe(x) ? x : null);
  const [i, o, read, write, total, reasoning] = vector;
  const valid = raw.every((n, j) => safe(n) || (n === undefined && [3, 5].includes(j)));
  const check = !u ? 'missing' : !valid ? 'invalid' : i+o !== total || total <= 0 || read+(write ?? 0) > i ||
    (reasoning ?? 0) > o ? 'inconsistent' : i > 4096 || o > 512 ? 'cap' : 'valid';
  const completed = e.type === 'response.completed' && r?.status === 'completed';
  const length = e.type === 'response.incomplete' && r?.status === 'incomplete' &&
    r.incomplete_details?.reason === 'max_output_tokens';
  return { kind: kinds.includes(e.type) ? e.type.slice(9) : 'other', identity: r?.model === target,
    disposition: completed ? 'completed' : length ? 'length' : 'other', check, vector };
}

export async function flight({ sdk, model, context, owner, prior, channel, append, transport, signal }) {
  const { provider } = model;
  const live = () => enforce(!signal.aborted && channel() && model.id === target && model.provider === provider);
  const history = structuredClone(prior);
  let sent = false, received = false, poisoned = false, end, http;
  const guard = test => {
    if (!test) poisoned = true;
    enforce(!poisoned);
  };
  live();
  const { ctx } = context.frame(owner, history, model);
  const stream = sdk.streamSimple(model, ctx, { reasoning: 'low', maxTokens: 512, signal, maxRetries: 0,
    cacheRetention: 'none', timeoutMs: 30000,
    async fetch(url, init) {
      guard(!sent && String(url) === model.baseUrl.replace(/\/$/, '') + '/responses' && init.method === 'POST' &&
        typeof init.body === 'string');
      const body = JSON.parse(init.body);
      const { expected } = context.frame(owner, history, model);
      const bytes = Buffer.byteLength(init.body);
      guard(same(body, expected) && bytes <= 8192);
      live();
      sent = true;
      append('attempt', { bytes, hash: digest(init.body) });
      const response = await transport(url, { ...init, redirect: 'error' });
      http = response.status;
      append('http', { status: http }); // before parsing, including 4xx, 5xx and empty streams
      received = true;
      return response;
    },
    onProviderStreamEvent(e, physical) {
      guard(received && physical.id === target && physical.provider === provider);
      if (!kinds.includes(e.type)) return;
      const info = terminal(e);
      append('terminal', info); // even when a subsequent check fails
      guard(!end && info.identity && info.check === 'valid' && info.disposition !== 'other');
      end = info;
    } });
  const a = await stream.result();
  const stop = stops.includes(a.stopReason) ? a.stopReason : 'other';
  const identity = a.model === target && a.provider === provider;
  const u = a.usage;
  const vector = [u?.input, u?.output, u?.cacheRead, u?.cacheWrite, u?.totalTokens, u?.reasoning ?? 0].map(x => safe(x) ? x : null);
  append('sdk', { stop, identity, vector });
  live();
  guard(sent && received && identity);
  if ([400, 422].includes(http) && !end && stop === 'error') return { kind: 'protocol-rejection', http };
  guard(http === 200 && end && (end.disposition === 'length' ? stop === 'length' : ['toolUse', 'stop'].includes(stop)));
  const [input, output, read, write, total, reasoning] = end.vector;
  guard(same(vector, [input-read-(write ?? 0), output, read, write ?? 0, total, reasoning ?? 0]));
  const micro = (20*input + 100*output - 18*read)/10;
  guard(!u.cost.totalFromProvider && Math.abs(u.cost.total*1e6-micro) < 0.0001 && micro <= maxMicroUsd);
  append('settled', { micro, nonCached: total-read });
  let action;
  if (stop === 'length') action = { kind: 'truncated' };
  else {
    const calls = a.content.filter(b => b.type === 'toolCall');
    if (stop === 'toolUse' || calls.length) {
      guard(stop === 'toolUse' && calls.length >= 1 && calls.length <= 3 && calls.every(b => b.name === 'read') &&
        new Set(calls.map(b => b.id)).size === calls.length);
      action = { kind: 'read', batch: calls.map(b => context.validate(b.arguments)) };
    } else {
      const config = context.config(a.content.filter(b => b.type === 'text').map(b => b.text).join(''));
      action = config ? { kind: 'config', config } : { kind: 'invalid' };
    }
  }
  live();
  append('action', structuredClone(action));
  return { ...action, micro };
}
