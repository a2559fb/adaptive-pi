// Read-only probes on real, synthetic Pi session files. Nothing is registered
// with the extension. No entry ID, session ID, path or text goes to the archive.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { buildSessionProjection, SessionManager } from '@earendil-works/pi-coding-agent';

export const layouts = ['plain', 'meta', 'rewrite', 'hide', 'gap', 'compact', 'open'];
const prompt = 'repeat';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const user = content => ({ role: 'user', content, timestamp: 100 });
export const answer = text => ({ role: 'assistant', api: 'fixture', provider: 'envfixture', model: 'script',
  content: [{ type: 'text', text }], timestamp: 101, stopReason: 'stop', usage: { ...cost, totalTokens: 0, cost } });
function message(id, m) {
  const text = typeof m.content === 'string' ? m.content : m.content.map(c => {
    assert.equal(c.type, 'text');
    return c.text;
  }).join('\n');
  return { id, role: m.role, text };
}
const conversational = m => m.role === 'user' || m.role === 'assistant';
const raw = entries => entries.filter(e => e.type === 'message' && conversational(e.message)).map(e => message(e.id, e.message));
const projected = view => view.entries.flatMap(e => e.messages.filter(conversational).map(m => message(e.sourceEntry.id, m)));
function neighborhood(rows, id) {
  const i = rows.findIndex(r => r.id === id);
  if (i === -1) return;
  return [rows[i-1] ?? null, rows[i], rows[i+1] ?? null];
}

// Require an existing endpoint explicitly: the SDK's general projection API can
// otherwise select the last entry when the requested end is absent.
export function pathTo(entries, end, allow) {
  const byId = new Map();
  for (const entry of entries) {
    if (!entry.id || byId.has(entry.id)) return;
    byId.set(entry.id, entry);
  }
  const chain = [], seen = new Set();
  let id = end;
  while (id !== null) {
    const entry = byId.get(id);
    if (!entry || seen.has(id) || !allow(id)) return;
    seen.add(id);
    chain.push(entry);
    id = entry.parentId;
  }
  if (chain.length) return chain.reverse();
}

// The historical cut is explicitly granted by the fixture, never chosen by a
// caller requesting an older version. It is not the active branch by default.
export function scopedRead(manager, grant, target, live, beforeEmit) {
  const expected = structuredClone(grant);
  function read() {
    const { actor, now, cancelled, allow } = live();
    if (!equal(actor, expected) || !Number.isFinite(now) || now >= expected.until || cancelled ||
        !expected.actor || !expected.provider || !expected.project || !expected.session || !expected.readerSession ||
        !expected.end || !Number.isFinite(expected.until) || !Number.isSafeInteger(expected.acl) ||
        !Number.isSafeInteger(expected.control) || expected.session !== manager.getSessionId() ||
        expected.project !== manager.getCwd()) return;
    const path = pathTo(manager.getEntries(), expected.end, allow);
    if (!path?.some(e => e.id === target)) return;
    return neighborhood(projected(buildSessionProjection(path, expected.end)), target);
  }
  try {
    const first = read();
    if (!first) return;
    beforeEmit?.();
    if (equal(first, read())) return first;
  } catch { return; }
}
function grantFor(manager, end) {
  return { project: manager.getCwd(), session: manager.getSessionId(), end, readerSession: 'later',
    actor: 'root', provider: 'envfixture', control: 1, acl: 1, until: 200 };
}
const liveFor = actor => ({ actor, now: 100, cancelled: false, allow: () => true });

function fixture(root, layout, order) {
  const folder = join(root, layout + order);
  const manager = SessionManager.create(root, folder);
  const S = manager.appendMessage(user('start'));
  const H = manager.appendMessage(answer('ready'));
  const X = manager.appendMessage(user(prompt));
  const sides = {};
  for (const side of order) {
    manager.branch(X);
    if (layout === 'meta') manager.appendModelChange('envfixture', 'script');
    const P = manager.appendMessage(answer(side + 'P'));
    if (layout === 'meta') manager.appendCustomEntry('fixture', { stage: 'one' });
    const U = manager.appendMessage(user(prompt));
    if (layout === 'meta') manager.appendCustomEntry('fixture', { stage: 'two' });
    const Q = manager.appendMessage(answer(side + 'Q'));
    const V = manager.appendMessage(user(prompt));
    const Z = layout !== 'open' ? manager.appendMessage(answer(side + 'Z')) : undefined;
    if (layout === 'rewrite') {
      manager.appendContextEdit(U, { content: side + 'edited' });
      manager.appendContextEdit(Q, { content: side + 'reply' });
    }
    if (layout === 'hide') manager.appendContextEdit(U, null);
    if (layout === 'gap') manager.appendContextEdit(Q, null);
    if (layout === 'compact') manager.appendCompaction('fixture summary', V, 500);
    sides[side] = { S, H, X, P, U, Q, V, Z, end: manager.getLeafId() };
  }
  const reopened = SessionManager.open(manager.getSessionFile(), folder, root);
  assert.equal(reopened.getSessionId(), manager.getSessionId());
  assert.equal(reopened.getLeafId(), sides[order.at(-1)].end);
  return { manager: reopened, sides, folder };
}

// Independent of SDK parent walking and context projection.
function truth(layout, side, ids) {
  const keys = { hide: 'SHXPQVZ', gap: 'SHXPUVZ', compact: 'VZ', open: 'SHXPUQV' }[layout] ?? 'SHXPUQVZ';
  const words = { S: 'start', H: 'ready', X: prompt, P: side + 'P', U: prompt, Q: side + 'Q', V: prompt, Z: side + 'Z' };
  if (layout === 'rewrite') Object.assign(words, { U: side + 'edited', Q: side + 'reply' });
  return [...keys].map(k => ({ id: ids[k], role: 'SXUV'.includes(k) ? 'user' : 'assistant', text: words[k] }));
}
function outcome(expected, observed) {
  if (!expected) return observed ? 'would_return' : 'suppressed';
  if (!observed) return 'missing';
  return equal(observed, expected) ? 'exact' : 'wrong';
}
const empty = () => ({ exact: 0, wrong: 0, missing: 0, suppressed: 0, would_return: 0 });
export function treeMatrix(root) {
  const cells = [], counts = { F: empty(), B: empty(), A: empty(), P: empty() };
  let branching = 0, divergent = 0, uniqueText = 0, textAbsent = 0;
  for (const layout of layouts) for (const order of ['LR', 'RL']) {
    const { manager, sides } = fixture(root, layout, order);
    const F = raw(manager.getEntries()), A = projected(manager.buildSessionProjection());
    const children = manager.getChildren(sides.L.X);
    assert.equal(manager.getEntry(sides.L.X).message.content, prompt);
    assert.equal(children.length, 2);
    assert.deepEqual(raw(manager.getBranch(sides.L.X)).map(r => r.id), [sides.L.S, sides.L.H, sides.L.X]);
    branching++;
    const successors = [];
    for (const side of ['L', 'R']) {
      const ids = sides[side];
      const expected = truth(layout, side, ids);
      const B = raw(manager.getBranch(ids.end));
      const grant = grantFor(manager, ids.end);
      const matches = expected.filter(m => m.role === 'user' && m.text === prompt).length;
      uniqueText += Number(matches === 1);
      textAbsent += Number(matches === 0);
      for (const key of ['X', 'U', 'V']) {
        const id = ids[key];
        const P = scopedRead(manager, grant, id, () => liveFor(grant));
        const target = neighborhood(expected, id);
        assert.deepEqual(P, target, `projection mismatch: ${layout} ${side} ${key}`);
        if (key === 'X' && P) successors.push(P[2]);
        const rank = { layout, order, side, key };
        for (const [k, result] of Object.entries({ F: neighborhood(F, id), B: neighborhood(B, id), A: neighborhood(A, id), P })) {
          rank[k] = outcome(target, result);
          counts[k][rank[k]]++;
        }
        cells.push(rank);
      }
    }
    if (successors.length === 2 && !equal(successors[0], successors[1])) divergent++;
  }
  assert.equal(cells.length, 84);
  return { counts, branching, divergent, uniqueText, textAbsent, cells };
}

export function guardControls(root) {
  const { manager, sides: { L, R }, folder } = fixture(root, 'plain', 'RL');
  const read = (actor, state, cb, id = L.U) => scopedRead(manager, actor, id, () => state, cb);
  const grant = grantFor(manager, L.end);
  assert.ok(read(grant, liveFor(grant)));
  const changes = {
    project: s => { s.actor.project = 'other'; }, session: s => { s.actor.session = 'wrong'; },
    end: s => { s.actor.end = R.end; }, reader: s => { s.actor.readerSession = 'new'; },
    provider: s => { s.actor.provider = 'other'; }, actor: s => { s.actor.actor = 'worker'; },
    control: s => { s.actor.control++; }, acl: s => { s.actor.acl++; },
    expired: s => { s.now = grant.until; }, cancel: s => { s.cancelled = true; },
    target: s => { s.allow = id => id !== L.U; }, neighbor: s => { s.allow = id => id !== L.Q; },
    ancestor: s => { s.allow = id => id !== L.S; },
  };
  for (const change of Object.values(changes)) {
    const early = liveFor(structuredClone(grant));
    change(early);
    assert.equal(read(grant, early), undefined);
    const late = liveFor(structuredClone(grant));
    let called = false;
    assert.equal(read(grant, late, () => { called = true; change(late); }), undefined);
    assert.ok(called);
  }
  assert.equal(read(grant, liveFor(grant), undefined, R.U), undefined);
  const file = manager.getSessionFile();
  const reopen = () => SessionManager.open(file, folder, root);
  manager.branch(R.end);
  assert.equal(manager.getLeafId(), R.end);
  const pointer_survived = reopen().getLeafId() === R.end;
  const saved = manager.branchWithSummary(R.end, 'summary');
  const after = reopen();
  const summary_survived = after.getLeafId() === saved && after.getLeafEntry().parentId === R.end;
  const path = after.createBranchedSession(L.end);
  const copy = SessionManager.open(path, folder, root);
  const sameEntry = copy.getEntry(L.U)?.id === L.U;
  const newSession = copy.getSessionId() !== grant.session;
  assert.equal(scopedRead(copy, grant, L.U, () => liveFor(grant)), undefined);
  const fresh = grantFor(copy, L.end);
  assert.ok(scopedRead(copy, fresh, L.U, () => liveFor(fresh)));
  return { rejected_per_boundary: Object.keys(changes).length, sibling_refused: true, old_session_refused: true,
    pointer_survived, summary_survived, same_entry_id: sameEntry, new_session_id: newSession };
}
