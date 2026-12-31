// Internal only. Keep the installed codec and its retry loop; supply no transport
// capable of sending a request. Do not inspect credentials, headers or request bodies.
import assert from 'node:assert/strict';
import { streamSimple } from '../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';

export const codes = { A: 'local-left', B: 'local-right' };
export const bare = 'shared';
export const virtual = { provider: 'local-menu', id: 'auto', name: 'menu' };
export const url = provider => `https://${provider}.invalid/v1`;
export const scripts = ['ok', 'unknown', 'reject', 'lost', 'early', 'cut', 'abort', 'wire', 'gap',
  'agent', 'both', 'again', 'read'];
const usage = { prompt_tokens: 13, completion_tokens: 3, total_tokens: 16,
  prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } };

function sse(name, dispatch) {
  const tool = name === 'read' && dispatch === 1;
  const delta = tool ? { tool_calls: [{ index: 0, id: 'local-call', type: 'function',
    function: { name: 'read', arguments: JSON.stringify({ path: 'source.txt' }) } }] } : { content: 'complete' };
  const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] }];
  if (!['abort', 'cut'].includes(name)) {
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] });
  }
  if (!['unknown', 'abort'].includes(name)) chunks.push({ choices: [], usage });
  const body = chunks.map(chunk => `data: ${JSON.stringify({ id: 'same', model: bare, ...chunk })}\n\n`).join('');
  return new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function outcome(name, dispatch, attempt) {
  if (name === 'reject') return 400;
  if (name === 'lost' || (name === 'gap' && attempt === 1)) return null;
  if ((['both', 'agent'].includes(name) && dispatch === 1) || (name === 'wire' && attempt === 1)) return 503;
  return 200;
}

export function stimulus(name, selection, log, check) {
  let routes = 0, dispatched = 0;
  const retry = { enabled: ['agent', 'both'].includes(name), maxRetries: 1, baseDelayMs: 1,
    provider: { maxRetries: Number(['wire', 'gap', 'both'].includes(name)) } };
  return { retry,
    route() {
      check(selection !== 'P' && ++routes <= 2, 'unexpected route');
      if (name === 'noRoute') throw new Error('synthetic route refusal');
      return selection === 'VB' || (selection === 'VX' && routes === 2) ? codes.B : codes.A;
    },
    respond(provider, model, ctx, options) {
      const n = ++dispatched;
      check(n <= 2 && name !== 'noRoute' && model.provider === provider && model.id === bare &&
        model.baseUrl === url(provider) && Object.values(codes).includes(provider), 'unexpected dispatch');
      check(options.maxRetries === retry.provider.maxRetries, 'provider retry settings');
      log('adapter', { provider, model: model.id, retries: options.maxRetries });
      if (name === 'early') throw new Error('synthetic adapter refusal');
      let attempt = 0;
      const fetch = async address => {
        check(String(address) === url(provider) + '/chat/completions' && ++attempt <= 2, 'unexpected transport');
        const status = outcome(name, n, attempt);
        log('transport', { provider, status });
        if (!status) throw new TypeError('synthetic disconnect');
        if (status === 200) return sse(name, n);
        const message = status === 503 ? '503 overloaded' : 'synthetic refusal';
        return Response.json({ error: { message } }, { status, headers: { 'retry-after-ms': '1' } });
      };
      assert.equal(process.permission?.has('net'), false);
      return streamSimple(model, ctx, { ...options, fetch });
    },
  };
}
