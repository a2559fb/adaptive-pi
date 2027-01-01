// No live entry point, default credentials, tools for running commands, or network fallback.
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';
import { terminal, maxMicroUsd } from './i16-flight.mjs';
import { codes, decide, schedule, workspace } from './i17-work.mjs';

export function admission(ordinal, spentE7, totalMs, pathMs) {
  return ordinal < 60 && spentE7+10*maxMicroUsd <= 1800000 && totalMs+30000 <= 600000 && pathMs+30000 <= 120000;
}

async function request({ sdk, model, context, prior, transport, emit, live, signal }) {
  const { provider, baseUrl } = model;
  let sent = false, status, end, poisoned = false;
  const guard = condition => {
    if (!condition) poisoned = true;
    enforce(!poisoned);
  };
  const { ctx } = context.frame(prior, model);
  const stream = sdk.streamSimple(model, ctx, { reasoning: 'low', maxTokens: 512, signal, maxRetries: 0,
    timeoutMs: 30000, cacheRetention: 'none',
    async fetch(url, init) {
      guard(!sent && String(url) === baseUrl.replace(/\/$/, '')+'/responses' && init.method === 'POST' &&
        typeof init.body === 'string' && Buffer.byteLength(init.body) <= 8192);
      const { expected } = context.frame(prior, model);
      guard(init.body === JSON.stringify(expected));
      live();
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
  async function path({ p, source }, arm, batches, inherited = 0) {
    const start = elapsed(), owner = Object.freeze({ p, arm });
    const duration = () => inherited+elapsed()-start;
    const allowed = key => key === owner && duration() <= 120000 && elapsed() <= 600000 && authorize(key);
    emit('open', { p, arm });
    const context = workspace(root, owner, allowed);
    const prior = [];
    async function deliver(batch, replay) {
      const results = await context.materialize(batch, AbortSignal.timeout(30000));
      emit('mount', { replay, reads: results.map(({ objects, bytes }) => [objects, bytes]) });
      prior.push({ batch, results });
    }
    for (const [j, batch] of batches.entries()) await deliver(batch, j < batches.length-1);
    while (prior.length < 4) {
      enforce(admission(requests, spent, elapsed(), duration()) && allowed(owner));
      const signal = AbortSignal.timeout(30000);
      const live = () => enforce(allowed(owner) && !signal.aborted);
      emit('start', { step: prior.length, ordinal: requests });
      const reply = await request({ sdk, model, context, prior, transport, emit, live, signal });
      const { content, batch, ...decision } = decide(p, reply);
      live();
      emit('action', { ...decision, ...(batch ? { calls: batch.map(xs => xs.map(s => codes[s]).join('')) } : {}) });
      if (!batch || prior.length === 3) {
        const written = content === undefined ? {} : { artifact: await context.submit(content, signal) };
        live();
        emit('finish', { outcome: batch ? 'exhausted' : decision.outcome, ...written });
        return null;
      }
      if (arm === 'P' && batch.some(xs => xs.includes(source))) {
        emit('split');
        return { batches: [...prior.map(x => x.batch), batch], inherited: duration() };
      }
      await deliver(batch, false);
    }
    throw Error('turn limit');
  }
  try {
    for (const entry of schedule) {
      const fork = await path(entry, 'P', []);
      if (fork) for (const arm of entry.branches) await path(entry, arm, fork.batches, fork.inherited);
    }
    emit('stop', { disposition: 'complete', requests, spent });
    return 'complete';
  } catch {
    emit('stop', { disposition: 'hold', after: phase, requests, spent });
    return 'hold';
  }
}
