// Only the fixture extension owns these grants. No real session discovery.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Type } from 'typebox';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { user, answer } from './i5-tree.mjs';
import { blank, nonHeader, view } from './i7-lookup.mjs';

export const marker = 'lilacshoal';
const removed = 'hiddenreef';
const lookup = 'history_search', read = 'history_read';
const visible = payload => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], details: {} });
const denied = () => visible({ unavailable: true });
const names = [lookup, read];
const source = 'opalharbor';
export function makeSource(project, dir, reader) {
  const m = SessionManager.create(project, dir);
  m.appendMessage(user('opening'));
  m.appendMessage(answer('ready'));
  const hidden = m.appendMessage(user(removed + ' ' + source));
  m.appendContextEdit(hidden, null);
  const x = m.appendMessage(user(marker + ' ' + source));
  const left = m.appendMessage(answer('pearlleft'));
  m.branch(x);
  const right = m.appendMessage(answer('pearlright'));
  const file = m.getSessionFile();
  return { project, dir, files: [{ file, session: m.getSessionId(), epoch: 1, ends: [left, right] }],
    listBytes: nonHeader(readFileSync(file, 'utf8')), actor: 'envfixture/root', reader, provider: 'envfixture',
    control: 1, acl: 1, until: 200, rawHost: true, readHistory: true };
}

export function bridge(scope) {
  const state = { actor: structuredClone(scope), now: 100, cancelled: false, allow: () => true };
  const api = view(scope, () => state);
  const refs = new Map();
  const counts = { searches: 0, reads: 0, scanned: 0, bytes: 0 };
  const allowed = (ctx, signal) => ctx.cwd === scope.project && ctx.sessionManager.getSessionId() === scope.reader &&
    ctx.model?.provider === scope.provider && `${ctx.model.provider}/${ctx.model.id}` === scope.actor && !signal?.aborted;
  function charge(meter) { counts.scanned += meter.scanned; counts.bytes += meter.bytes; }
  async function execute(name, args, signal, ctx, beforeEmit) {
    if (!allowed(ctx, signal)) return denied();
    const meter = blank();
    if (name === lookup) {
      counts.searches++;
      const result = await api.search([args.query], 'P', meter, { beforeEmit });
      charge(meter);
      if (!result || !allowed(ctx, signal) || state.cancelled || !Number.isFinite(state.now) || state.now >= scope.until ||
          !isDeepStrictEqual(state.actor, scope) || !scope.files.every(f => f.ends.every(end => state.allow(f.session, end)))) return denied();
      const locations = result[0].map(item => {
        const ref = randomBytes(12).toString('hex');
        assert.ok(!refs.has(ref));
        refs.set(ref, item);
        return { ref };
      });
      return visible({ locations });
    }
    if (name !== read || !refs.has(args.ref)) return denied();
    counts.reads++;
    const result = api.open(refs.get(args.ref), meter, beforeEmit);
    charge(meter);
    if (!result || !allowed(ctx, signal)) return denied();
    return visible({ messages: result.map(m => m && ({ role: m.role, blocks: m.blocks })) });
  }
  function contains(value) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(removed));
    return { body: [marker, 'pearlleft', 'pearlright'].some(s => text.includes(s)),
      address: [...refs.keys()].some(s => text.includes(s)) };
  }
  const revoke = () => { state.actor.acl++; state.actor.readHistory = false; };
  return { state, counts, execute, contains, revoke };
}

export function install(arm, host, observe) {
  return pi => {
    if (['T0', 'T'].includes(arm)) pi.on('session_start', () => {
      const active = pi.getActiveTools();
      if (!active.includes('tool_search')) pi.setActiveTools([...active, 'tool_search']);
    });
    if (!['P', 'T0'].includes(arm)) {
      const exposure = ['H', 'T'].includes(arm) ? 'deferred' : 'direct';
      for (const name of names) {
        pi.registerTool({ name, label: name, exposure, defaultActive: arm === 'D',
          description: name === lookup ? 'Search user messages in authorized session history by literal text.' :
            'Read a user message and its neighbors in authorized session history.',
          parameters: name === lookup ? Type.Object({ query: Type.String({ minLength: 1 }) }) :
            Type.Object({ ref: Type.String({ minLength: 1 }) }),
          annotations: { readOnlyHint: true, openWorldHint: false },
          execute: (_id, args, signal, _update, ctx) => host.execute(name, args, signal, ctx),
        });
      }
    }
    if (arm === 'L') pi.on('tool_result', event => {
      if (event.toolName !== 'memory_search' || event.isError || !host.state.actor.readHistory) return;
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names])]);
    });
    // An audit-only barrier. Remove BOTH pieces of each single-action pair
    // before any resumed, no-longer-authorized request reaches the transport.
    pi.on('context', event => {
      if (host.state.actor.readHistory) return;
      observe(host.contains(event.messages));
      const messages = event.messages.filter(m => {
        if (m.role === 'toolResult') return !names.includes(m.toolName);
        if (m.role !== 'assistant') return true;
        return !m.content.some(c => c.type === 'toolCall' && names.includes(c.name));
      });
      assert.deepEqual(host.contains(messages), { body: false, address: false });
      return { messages };
    });
  };
}

export async function controls(project) {
  const scope = makeSource(project, join(project, 'sources'), 'current');
  const ctx = { cwd: project, model: { provider: 'envfixture', id: 'root' }, sessionManager: { getSessionId: () => 'current' } };
  const find = (h, before) => h.execute(lookup, { query: source }, undefined, ctx, before);
  const changes = {
    project: h => { h.state.actor.project = 'other'; }, reader: h => { h.state.actor.reader = 'other'; },
    provider: h => { h.state.actor.provider = 'other'; }, actor: h => { h.state.actor.actor = 'other'; },
    expired: h => { h.state.now = 200; }, cancelled: h => { h.state.cancelled = true; },
    generation: h => { h.state.actor.files[0].epoch++; }, cut: h => { h.state.actor.files[0].ends.pop(); },
    revoked: h => h.revoke(),
  };
  for (const change of Object.values(changes)) for (const late of [false, true]) for (const kind of names) {
    const h = bridge(scope);
    const [point] = JSON.parse((await find(h)).content[0].text).locations;
    let changed = false;
    const alter = () => { changed = true; change(h); };
    if (!late) alter();
    const result = await h.execute(kind, kind === read ? point : { query: source }, undefined, ctx, late ? alter : undefined);
    assert.ok(changed);
    assert.deepEqual(result, denied());
  }
  const h = bridge(scope);
  const [point] = JSON.parse((await find(h)).content[0].text).locations;
  for (const bad of [{ ...ctx, cwd: 'elsewhere' }, { ...ctx, sessionManager: { getSessionId: () => 'other' } },
    { ...ctx, model: { provider: 'second', id: 'root' } }, { ...ctx, model: { provider: 'envfixture', id: 'worker' } }]) {
    for (const kind of names) assert.deepEqual(await h.execute(kind, kind === read ? point : { query: source }, undefined, bad), denied());
  }
  assert.deepEqual(await bridge(scope).execute(read, point, undefined, ctx), denied());
  assert.deepEqual(await h.execute(read, { ref: 'unknown' }, undefined, ctx), denied());
  assert.deepEqual(await h.execute(read, point, AbortSignal.abort(), ctx), denied());
  return { changes: Object.keys(changes), stages: 4, callerChecks: 8, otherChecks: 3 };
}
