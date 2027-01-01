// No live entry point, default credentials, tools for running commands, or network fallback.
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';
import { decide, project, schedule } from './k1-work.mjs';

const safe = n => Number.isSafeInteger(n) && n >= 0;
const kinds = ['response.completed', 'response.incomplete', 'response.failed'];
export const maxMicroUsd = 27648;

export function terminal(e) {
  const r = e.response, u = r?.usage;
  const raw = [u?.input_tokens, u?.output_tokens, u?.input_tokens_details?.cached_tokens,
    u?.input_tokens_details?.cache_write_tokens, u?.total_tokens, u?.output_tokens_details?.reasoning_tokens];
  const vector = raw.map(x => safe(x) ? x : null);
  const [i, o, read, write, total, reasoning] = vector;
  const valid = raw.every((n, j) => safe(n) || (n === undefined && [3, 5].includes(j)));
  const check = !u ? 'missing' : !valid ? 'invalid' : i+o !== total || total <= 0 || read+(write ?? 0) > i ||
    (reasoning ?? 0) > o ? 'inconsistent' : i > 6144 || o > 1536 ? 'cap' : 'valid';
  const completed = e.type === 'response.completed' && r?.status === 'completed';
  const length = e.type === 'response.incomplete' && r?.status === 'incomplete' &&
    r.incomplete_details?.reason === 'max_output_tokens';
  return { kind: kinds.includes(e.type) ? e.type.slice(9) : 'other', identity: r?.model === target,
    disposition: completed ? 'completed' : length ? 'length' : 'other', check, vector };
}

export function admission(ordinal, spentE7, totalMs, pathMs) {
  return ordinal < 112 && spentE7+10*maxMicroUsd <= 4200000 && totalMs+45000 <= 900000 && pathMs+45000 <= 180000;
}

async function request({ sdk, model, context, prior, transport, emit, live, reserve, signal }) {
  const { provider, baseUrl } = model;
  let sent = false, status, end, poisoned = false;
  const guard = condition => {
    if (!condition) poisoned = true;
    enforce(!poisoned);
  };
  const { ctx } = context.frame(prior, model);
  const stream = sdk.streamSimple(model, ctx, { reasoning: 'low', maxTokens: 1536, signal, maxRetries: 0,
    timeoutMs: 45000, cacheRetention: 'none',
    async fetch(url, init) {
      guard(!sent && String(url) === baseUrl.replace(/\/$/, '')+'/responses' && init.method === 'POST' &&
        typeof init.body === 'string' && Buffer.byteLength(init.body) <= 12288);
      const { expected } = context.frame(prior, model);
      guard(init.body === JSON.stringify(expected));
      live();
      reserve();
      sent = true;
      emit('attempt', { bytes: Buffer.byteLength(init.body), hash: digest(init.body) });
      const response = await transport(url, { ...init, redirect: 'error' });
      status = response.status;
      emit('http', { status });
      guard(status === 200);
      return response;
    },
    onProviderStreamEvent(e, physical) {
      guard(status === 200 && physical.id === target && physical.provider === provider && physical.api === 'openai-responses');
      if (!['response.completed', 'response.incomplete', 'response.failed'].includes(e.type)) return;
      const info = terminal(e);
      emit('terminal', info);
      guard(!end && info.identity && info.check === 'valid' && info.disposition !== 'other');
      end = info;
    } });
  const reply = await stream.result();
  const stop = ['stop', 'length', 'toolUse', 'error', 'aborted'].includes(reply.stopReason) ? reply.stopReason : 'other';
  const u = reply.usage;
  const vector = [u?.input, u?.output, u?.cacheRead, u?.cacheWrite, u?.totalTokens, u?.reasoning ?? 0]
    .map(x => Number.isSafeInteger(x) && x >= 0 ? x : null);
  const identity = reply.model === target && reply.provider === provider && reply.api === 'openai-responses';
  emit('sdk', { identity, stop, vector });
  live();
  guard(sent && status === 200 && identity && end &&
    (end.disposition === 'length' ? stop === 'length' : ['toolUse', 'stop'].includes(stop)));
  const [i, o, read, write, total, reason] = end.vector;
  guard(same(vector, [i-read-(write ?? 0), o, read, write ?? 0, total, reason ?? 0]));
  const usdE7 = 20*i+100*o-18*read;
  guard(!u.cost.totalFromProvider && Math.abs(1e7*u.cost.total-usdE7) < 0.001 && usdE7 <= 10*maxMicroUsd);
  emit('settled', { usdE7, nonCached: total-read });
  return reply;
}

export async function run({ sdk, model, root, now, append, transport, authorize }) {
  const begin = now(), elapsed = () => Math.ceil(now()-begin);
  let requests = 0, spent = 0, phase = 'init';
  function emit(event, data = {}) {
    append({ event, ms: elapsed(), ...data });
    phase = event;
    if (event === 'attempt') requests++;
    if (event === 'settled') spent += data.usdE7;
  }
  async function path({ p, engine }, arm, open, fork) {
    const start = elapsed(), owner = Object.freeze({ p, engine, arm });
    const used = () => (fork?.ms ?? 0)+elapsed()-start;
    const allowed = key => key === owner && used() <= 180000 && elapsed() <= 900000 && authorize(key);
    const reserve = () => enforce(allowed(owner) && admission(requests,spent,elapsed(),used()));
    emit('open', { p, engine, arm });
    const context = open(owner, allowed);
    const prior = fork ? [...fork.prior] : [];
    if (fork) {
      // A single physical execution for each non-variant action in the split frame.
      const restored = [...fork.results], signal = AbortSignal.timeout(45000);
      for (const [index, receipt] of restored.entries()) if (receipt === null) {
        restored[index] = await context.perform('T',prior.length,index,signal,emit);
      }
      prior.push(restored);
    }
    while (prior.length < 4) {
      reserve();
      const signal = AbortSignal.timeout(45000);
      const live = () => enforce(allowed(owner) && !signal.aborted);
      emit('start', { step:prior.length, ordinal:requests });
      const reply = await request({ sdk, model, context, prior, transport, emit, live, reserve, signal });
      const { content, ...action } = decide(owner,reply);
      live();
      emit('action',action);
      if (action.outcome !== 'query' || prior.length === 3) {
        const written = content === undefined ? {} : { artifact:await context.submit(content,signal) };
        live();
        emit('finish',{ outcome:action.outcome === 'query' ? 'exhausted' : action.outcome, ...written });
        return null;
      }
      const results = [];
      for (const [index,code] of action.batch.entries()) {
        results.push(arm === 'P' && code === 'T' ? null : await context.perform(code,prior.length,index,signal,emit));
      }
      live();
      if (results.includes(null)) {
        const ms = used();
        emit('split',{ inheritedMs:ms });
        return { prior, results, ms };
      }
      prior.push(results);
    }
    throw Error('turn limit');
  }
  try {
    for (const entry of schedule) {
      const open = project(root,entry);
      const fork = await path(entry,'P',open,null);
      if (fork) for (const arm of entry.branches) await path(entry,arm,open,fork);
    }
    emit('stop', { disposition:'complete', requests, spent });
    return 'complete';
  } catch {
    emit('stop', { disposition:'hold', after:phase, requests, spent });
    return 'hold';
  }
}
