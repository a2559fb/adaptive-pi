// Only closed synthetic Pi sessions. No command, tool, assistant or classifier runs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent';
import { getVirtualModelState, VIRTUAL_MODEL_STATE_ENTRY } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js';

export const cases = ['plain', 'complex', 'absent', 'near', 'late', 'blocks', 'sameuser', 'samecustom', 'bash',
  'excluded', 'compact', 'branch', 'warm', 'retry', 'denied', 'planread', 'edit', 'write', 'failure', 'mixed',
  'reset', 'overlay', 'shell', 'implementation', 'retryedit', 'direct'];
export const names = { S: 'gpt-5.6-sol', T: 'gpt-5.6-terra', L: 'gpt-5.6-luna',
  H: 'claude-haiku-4-5', O: 'claude-sonnet-4-5' };
export const provider = code => ['H', 'O'].includes(code) ? 'anthropic' : 'openai-codex';
export const marker = 'iriscanyon', plain = 'cobaltplain';
export const secret = { history: 'mistquarry', tool: 'birchfield', failure: 'rosefen' };
const timestamp = 1750000000000;
const text = text => ({ type: 'text', text });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
function reply(code, content, stopReason = 'stop') {
  return { role: 'assistant', api: 'local-only', provider: provider(code), model: names[code], thinkingLevel: 'low',
    stopReason, content, timestamp, usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
export function sample(root, index) {
  const name = cases[index];
  assert.ok(name);
  const dir = join(root, 'case-' + index);
  const writer = SessionManager.create(root, dir);
  const grants = new Set();
  const user = (content, permit = true) => {
    const id = writer.appendMessage({ role: 'user', content: typeof content === 'string' ? [text(content)] : content, timestamp });
    if (permit) grants.add(id);
  };
  const custom = () => writer.appendMessage({ role: 'custom', customType: 'fixture', display: false, content: marker, timestamp });
  const bash = excludeFromContext => writer.appendMessage({ role: 'bashExecution', command: 'fixture', output: marker,
    exitCode: 0, cancelled: false, truncated: false, excludeFromContext, timestamp });
  const tool = (toolName, isError = false, id = 'call1') => {
    const call = { type: 'toolCall', id, name: toolName, arguments: { path: 'ordinary.txt' } };
    writer.appendMessage(reply('T', [call], 'toolUse'));
    writer.appendMessage({ role: 'toolResult', toolCallId: id, toolName, content: [text(secret.tool)],
      details: { local: true }, isError, timestamp });
  };
  user(secret.history + ' stone'.repeat(512));
  const base = writer.appendMessage(reply(name === 'warm' ? 'S' : 'L', [text('earlier')]));
  if (index >= cases.indexOf('planread')) {
    const state = name === 'implementation' ? { phase: 'implementation', model: names.L } : { phase: 'planning', model: names.T };
    writer.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { provider: 'jev', modelId: 'auto', state });
  }
  let reason = index < cases.indexOf('planread') ? 'user' : 'continuation';
  switch (name) {
    case 'plain': user(plain); break;
    case 'complex': case 'absent': case 'warm': user(marker); break;
    case 'near': user(marker); user(plain); break;
    case 'late': user('z'.repeat(16000) + marker); break;
    case 'blocks': user([text(plain), text(marker)]); break;
    case 'sameuser': user(plain); user(marker); break;
    case 'samecustom': user(plain); custom(); break;
    case 'bash': case 'excluded': user(plain); bash(name === 'excluded'); break;
    case 'compact': writer.appendCompaction(marker, null, 1200); reason = 'continuation'; break;
    case 'branch': user('abandoned'); writer.branchWithSummary(base, marker); break;
    case 'retry': user(marker); reason = 'retry'; break;
    case 'denied': user(marker, false); break;
    case 'planread': user(plain); tool('read'); break;
    case 'edit': user(plain); tool('edit'); break;
    case 'write': user(plain); tool('write'); break;
    case 'failure': user(plain); tool('edit', true); break;
    case 'mixed': user(plain); tool('edit'); tool('read', false, 'call2'); break;
    case 'reset': user(plain); tool('edit'); user(marker); reason = 'user'; break;
    case 'overlay': user(plain); tool('edit'); custom(); break;
    case 'shell': user(plain); tool('edit'); bash(false); break;
    case 'implementation': user(marker); reason = 'user'; break;
    case 'retryedit': user(plain); tool('edit'); reason = 'retry'; break;
    case 'direct': user(marker); reason = 'direct'; break;
    default: assert.fail('unregistered case');
  }
  const file = writer.getSessionFile(), source = readFileSync(file, 'utf8');
  const reopened = SessionManager.open(file, dir, root);
  const branch = reopened.getBranch(), projection = reopened.buildSessionProjection();
  const stored = getVirtualModelState(branch, 'jev', 'auto');
  const messages = [], origins = [];
  for (const e of projection.entries) {
    for (const m of e.messages) {
      const converted = convertToLlm([m]);
      for (const message of converted) {
        const origin = { entry: e.sourceEntry.id, role: m.role, index: messages.length };
        origins.push(origin);
        messages.push(message);
      }
    }
  }
  assert.deepEqual(messages, convertToLlm(projection.messages));
  assert.equal(readFileSync(file, 'utf8'), source);
  const failed = reason === 'retry' ? { ...reply('O', [], 'error'), errorMessage: secret.failure, thinkingLevel: 'medium' } : undefined;
  const scope = { session: reopened.getSessionId(), leaf: reopened.getLeafId(), generation: 1, recipient: 'local-classifier' };
  return { name, source, grants: [...grants], origins, scope, messages, stored, reason, failed };
}
