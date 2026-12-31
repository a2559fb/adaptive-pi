// All operations below are on one isolated fixture. Never decide a response
// from a route, the previous reply, the presence of memory, or the prompt.
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { marker as A, plain as B } from './i11-samples.mjs';

const note = (content = B) => ({ customType: 'fixture-note', display: false, content });
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };

export function schedule(name, log, current) {
  const send = async (mode, word) => {
    log('enqueue', { mode, word });
    const session = current();
    if (mode === 'steer' || mode === 'followUp') {
      assert.equal(await session[mode](word), 'queued');
    } else {
      const options = mode === 'next' ? { deliverAs: 'nextTurn' } : { triggerTurn: mode === 'pulse' };
      await session.sendCustomMessage(note(), options);
    }
  };
  let prepared = false, forced = false;
  return {
    install(pi) {
      if (name === 'transform') pi.on('input', e => {
        assert.equal(e.text, B);
        log('transform', { from: B, to: A });
        return { action: 'transform', text: A };
      });
      pi.on('before_agent_start', async () => {
        if (prepared) return;
        prepared = true;
        if (name === 'preSteer') await send('steer', B);
        if (name === 'preSame') await send('steer', A);
        if (name === 'preFollow') await send('followUp', B);
      });
      if (name === 'forced') pi.on('turn_end', e => {
        if (forced) return;
        forced = true;
        log('force', { after: e.messageEntryId });
        return { entries: [{ type: 'custom_message', ...note() }], continue: true };
      });
    },
    async start(reopened) {
      const session = current();
      if (reopened) {
        assert.equal(name, 'reopen');
        return session.prompt(B);
      }
      if (name === 'extension') return session.sendUserMessage(A);
      if (name === 'transform') return session.prompt(B);
      if (name === 'custom') return session.sendCustomMessage(note(A), { triggerTurn: true });
      if (name === 'next') await send('next');
      await session.prompt(A);
      if (name === 'again') await session.prompt(B);
    },
    async reply(model, n) {
      if (n === 1) {
        if (['steer', 'writeSteer', 'retrySteer'].includes(name)) await send('steer', B);
        if (['follow', 'writeFollow', 'retryFollow'].includes(name)) await send('followUp', B);
        if (['serial', 'batch', 'reverse'].includes(name)) {
          await send(name === 'reverse' ? 'followUp' : 'steer', A);
          await send('steer', B);
        }
        if (name === 'writeNote') await send('passive');
        if (name === 'pulse') await send('pulse');
      }
      const fail = name.startsWith('retry') && n === (name === 'retryWrite' ? 2 : 1);
      const write = name.startsWith('write') || name === 'retryWrite';
      const action = n === 1 && (write || name === 'read');
      const block = action ? { type: 'toolCall', id: 'fixture-call', name: write ? 'write' : 'read',
        arguments: write ? { path: 'result.txt', content: 'clover' } : { path: 'source.txt' } } : { type: 'text', text: 'acknowledged' };
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), content: fail ? [] : [block], usage: structuredClone(usage),
        stopReason: fail ? 'error' : action ? 'toolUse' : 'stop', ...(fail ? { errorMessage: '503 overloaded' } : {}) };
      const response = createAssistantMessageEventStream();
      response.push({ type: 'start', partial: { ...message, content: [] } });
      if (fail) response.push({ type: 'error', reason: 'error', error: message });
      else response.push({ type: 'done', reason: message.stopReason, message });
      response.end();
      return response;
    },
  };
}
