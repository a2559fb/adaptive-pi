// Experiment-only. One owner object per consult, one in-memory transport.
// Callbacks close over the owner. No message, time or provider ID acts as a key.
import { RuntimeBudget } from '../../src/resources/budget.ts';
import { TaskEnvelopeTracker } from '../../src/runtime/task-envelope.ts';

const terminal = new Set(['response.completed', 'response.incomplete', 'response.failed']);

function counters(event, id) {
  const r = event.response;
  if (r?.model !== id || event.type !== 'response.' + r.status) return;
  const u = r.usage;
  const input = u?.input_tokens, output = u?.output_tokens, total = u?.total_tokens;
  const read = u?.input_tokens_details?.cached_tokens, write = u?.input_tokens_details?.cache_write_tokens;
  const reasoning = u?.output_tokens_details?.reasoning_tokens;
  if (![input, output, total, read, write, reasoning].every(x => Number.isSafeInteger(x) && x >= 0) ||
      total === 0 || input + output !== total || read + write > input || reasoning > output) return;
  return { inputTokens: input - read - write, outputTokens: output, cacheReadTokens: read,
    cacheWriteTokens: write, totalTokens: total, reasoningTokens: reasoning };
}

export function capture(owner, target, authorized) {
  const { id, provider, api } = target;
  let attempts = 0, terminals = 0, usage, closed = false, valid = api === 'openai-responses';
  const accept = (key, model) => {
    if (closed || key !== owner) return false;
    valid &&= model.provider === provider && id === model.id && api === model.api && authorized();
    return valid;
  };
  return {
    begin(key, model) {
      if (!accept(key, model)) return false;
      valid = ++attempts === 1;
      return valid;
    },
    observe(key, model, event) {
      if (!accept(key, model)) return false;
      if (!attempts) return valid = false;
      if (terminal.has(event.type)) {
        terminals++;
        usage = terminals === 1 ? counters(event, id) : undefined;
      }
      return true;
    },
    close(key, model) {
      if (closed || key !== owner) return;
      const ok = accept(key, model);
      closed = true;
      return ok && attempts === 1 && terminals === 1 ? usage : undefined;
    },
  };
}

export const constraints = { maxRequests: 2, maxConcurrency: 1, maxAgents: 1,
  maxRecursion: 0, defaultTimeoutMs: 8000 };

export function account(resource, usage) {
  const budget = new RuntimeBudget({ ...constraints, maxTokens: 30 });
  const env = new TaskEnvelopeTracker({ taskId: 'trial', startedAt: 0, limits: { maxTotalTokens: 30 } });
  budget.settleReservation(budget.startOperation('consult'), usage ?? {});
  budget.release();
  env.settleReservation(env.reserveRequest(resource, 'child'), usage ?? {});
  function probe(n) {
    const attempt = (f, message) => {
      try { f(); return true; } catch (e) { if (!e.message.includes(message)) throw e; return false; }
    };
    return [attempt(() => budget.releaseReservation(budget.reserve({ tokens: n })), 'maxTokens'),
      attempt(() => env.releaseReservation(env.reserveRequest(resource, 'child', { totalTokens: n })), 'maxTotalTokens')];
  }
  return { usage: usage ?? null, next: [probe(1), probe(15)], budget: budget.snapshot(), envelope: env.snapshot() };
}
