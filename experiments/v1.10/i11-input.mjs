// These shapes implement only the fields read by the two locked examples.
// A JavaScript getter is an observation mechanism, not a plugin sandbox.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';

export const arms = ['F', 'Z', 'M', 'A', 'E', 'U', 'Q', 'G'];
export const denied = new Error('unavailable');
export const userText = message => typeof message.content === 'string' ? message.content :
  message.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
const lastUser = messages => messages.findLastIndex(m => m.role === 'user');

// Bound before reduction, by the authorized host. Only the host holds origins
// and the live grant set. Equality of rendered text is not provenance.
export function permit(fixture, live) {
  const index = lastUser(fixture.messages);
  const target = fixture.messages[index];
  const original = target && structuredClone(target);
  const origin = fixture.origins[index];
  const binding = { ...origin }, scope = { ...fixture.scope };
  const known = new Set(fixture.grants);
  return (messages, position) => {
    if (!scope.session || !scope.leaf || scope.recipient !== 'local-classifier' || !Number.isSafeInteger(scope.generation) ||
        !same(scope, live.scope) || live.cancelled || index < 0 || index !== position || messages !== fixture.messages ||
        messages[position] !== target || !same(target, original) || lastUser(messages) !== index ||
        origin?.role !== 'user' || origin.index !== index ||
        !origin.entry || !same(fixture.origins[index], binding) || !known.has(origin.entry) || !live.grants.has(origin.entry)) throw denied;
  };
}

export function reduce(request, arm, authorize, log) {
  assert.ok(arms.includes(arm));
  const all = request.messages, index = lastUser(all);
  log.headers = [];
  log.opened = false;
  const check = () => { if (arm === 'G') authorize(all, index); };
  if (arm === 'G' && request.state !== undefined) {
    const state = request.state;
    if (!state || !['planning', 'implementation'].includes(state.phase) ||
        typeof state.model !== 'string' || !state.model) throw denied;
  }
  const expose = () => {
    check();
    const content = userText(all[index]).slice(0, 16000);
    check();
    log.text = content;
    return content;
  };
  function list() {
    log.opened = true;
    const out = [];
    if (index >= 0 && arm !== 'A') {
      const user = { role: 'user' };
      if (arm === 'E') user.content = '';
      else if (arm === 'U') user.content = expose();
      else Object.defineProperty(user, 'content', { enumerable: true, get: expose });
      out.push(user);
    }
    for (const m of all.slice(arm === 'A' ? 0 : index + 1)) {
      if (m.role === 'toolResult') out.push({ role: 'toolResult', toolName: m.toolName, isError: m.isError });
    }
    log.headers = out.map(m => m.role === 'user' ? 'user' : [m.toolName, m.isError]);
    return out;
  }
  if (arm === 'F' || arm === 'Z') {
    log.opened = all.length > 0;
    if (index >= 0) log.text = userText(all[index]);
    return request;
  }
  const { messages: unused, failed, ...view } = request;
  if (failed) view.failed = { model: failed.model, thinkingLevel: failed.thinkingLevel };
  if (arm === 'M') view.messages = [];
  else if (arm === 'Q' || arm === 'G') {
    let cached;
    Object.defineProperty(view, 'messages', { enumerable: true, get: () => cached ??= list() });
  } else view.messages = list();
  return view;
}
