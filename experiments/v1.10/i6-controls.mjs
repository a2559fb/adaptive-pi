import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { MemoryStore } from '../../src/memory/store.ts';
import { answer, user } from './i5-tree.mjs';
import { deliver, hash, inspect, ledger } from './i6-link.mjs';

const value = 'clayisland';
const event = () => user([{ type: 'text', text: value }]);
function captureControls(root) {
  const m = SessionManager.create(root, join(root, 'control'));
  const base = m.appendMessage(answer('ready'));
  const msg = event();
  const token = { session: m.getSessionId(), file: m.getSessionFile(), cwd: m.getCwd(),
    object: new WeakSet([msg]), base, contentHash: hash(value).slice(0, 32) };
  const refusals = [];
  function deny(name, manager = m, t = token) {
    assert.equal(inspect(manager, t).P, null);
    refusals.push(name);
  }
  deny('no_pending', m, null);
  m.appendMessage(structuredClone(msg));
  deny('distinct_object');
  const target = m.appendMessage(msg);
  assert.equal(inspect(m, token).P, target);
  deny('post_start_base', m, { ...token, base: target });
  deny('wrong_session', m, { ...token, session: 'other' });
  deny('unreachable', m, { ...token, base: 'unreachable' });
  deny('broken_path', { getCwd: () => token.cwd, getSessionFile: () => token.file, getSessionId: () => token.session,
    getLeafId: () => target, getEntry: id => id === target ? m.getEntry(id) : undefined });
  deny('cycle', { getCwd: () => token.cwd, getSessionFile: () => token.file, getSessionId: () => token.session,
    getLeafId: () => target, getEntry: () => ({ ...m.getEntry(target), parentId: target }) });
  const volatile = SessionManager.inMemory();
  const prev = volatile.appendMessage(answer('start'));
  volatile.appendMessage(msg);
  deny('no_file', volatile, { ...token, cwd: volatile.getCwd(), file: volatile.getSessionFile(),
    session: volatile.getSessionId(), base: prev });
  m.appendMessage(msg);
  deny('object_reused');
  m.branch(base);
  const selected = m.appendMessage(msg);
  for (let i = 0; i < 31; i++) m.appendCustomEntry('padding', { i });
  assert.equal(inspect(m, token).P, selected);
  m.appendCustomEntry('padding', { i: 31 });
  deny('over_32');
  return refusals;
}

function fixture() {
  const m = SessionManager.inMemory();
  const base = m.appendMessage(answer('begin'));
  const id = m.appendMessage(event());
  const end = m.appendMessage(answer('one'));
  m.branch(base);
  const sibling = m.appendMessage(event());
  const other = m.appendMessage(answer('two'));
  const edited = m.appendContextEdit(sibling, { content: [{ type: 'text', text: 'changed' }] });
  const hidden = m.appendContextEdit(sibling, null);
  const grant = { actor: 'host', provider: 'envfixture', session: m.getSessionId(), project: m.getCwd(), readerSession: 'reader',
    projectId: 'project', end, until: 200, originalAccess: true, acl: 1, control: 1, generation: 1, journalGeneration: 1 };
  const live = { actor: { ...grant }, now: 100, cancelled: false, allow: () => true };
  let clock = 100, generation = 1, journalGeneration = 1;
  const store = new MemoryStore(':memory:', { now: () => clock });
  const links = ledger(':memory:');
  const input = { projectId: grant.projectId, sessionId: grant.session, sourceActor: 'user', rawText: value,
    messageRef: 'marker', allowedProviders: [grant.provider], retentionUntil: 250 };
  const row = store.journal.append(input, 'refs');
  links.put(row.id, id, true);
  links.put(row.id, sibling, false);
  const sources = { manager: m, journal: store.journal, links,
    authorized: g => g.generation === generation && g.journalGeneration === journalGeneration };
  const remove = () => store.journal.deleteEntry(row.id, { actorType: 'runtime', actorId: 'fixture' });
  const read = (late, target = id, j = row.id, expected = grant) => deliver(sources, expected, j, target, () => live, late);
  return { live, grant, id, sibling, other, hidden, edited, read, base, remove,
    expire() { clock = 250; }, replaceFile() { generation++; },
    replaceRow() { remove(); store.journal.append({ ...input, id: row.id }, 'refs'); journalGeneration++; },
    removeLink() { links.db.prepare('DELETE FROM links WHERE entry=?').run(id); },
    close() { links.close(); store.close(); } };
}
function accessControls() {
  const changes = {
    project: f => { f.live.actor.projectId = 'wrong'; }, session: f => { f.live.actor.session = 'wrong'; },
    reader: f => { f.live.actor.readerSession = 'wrong'; }, actor: f => { f.live.actor.actor = 'wrong'; },
    provider: f => { f.live.actor.provider = 'wrong'; }, branch: f => { f.live.actor.end = f.other; },
    raw_permission: f => { f.live.actor.originalAccess = false; }, revoked_ancestor: f => { f.live.allow = id => id !== f.base; },
    revoked_target: f => { f.live.allow = id => id !== f.id; }, control: f => { f.live.actor.control++; },
    acl: f => { f.live.actor.acl++; }, stale_cut: f => { f.live.now = 200; }, cancelled: f => { f.live.cancelled = true; },
    expired_row: f => f.expire(), deleted_row: f => f.remove(), new_file_epoch: f => f.replaceFile(),
    recreated_row: f => f.replaceRow(), deleted_link: f => f.removeLink(),
  };
  for (const change of Object.values(changes)) for (const late of [false, true]) {
    const f = fixture();
    try {
      assert.equal(f.read()?.id, f.id);
      let called = false;
      if (!late) change(f);
      assert.equal(f.read(late ? () => { called = true; change(f); } : undefined), undefined);
      assert.equal(called, late);
    } finally { f.close(); }
  }
  const f = fixture();
  try {
    assert.equal(f.read(undefined, f.sibling), undefined);
    assert.equal(f.read(undefined, f.id, 'absent'), undefined);
    const check = (delta, ok) => {
      f.live.actor = { ...f.grant, ...delta };
      assert.equal(f.read(undefined, f.sibling, undefined, f.live.actor)?.id, ok ? f.sibling : undefined);
    };
    check({ end: f.other }, true);
    check({ end: f.hidden }, false);
    check({ end: f.edited }, false);
    check({ end: f.other, provider: 'other' }, false);
    check({ end: f.other, originalAccess: false }, false);
  } finally { f.close(); }
  return Object.keys(changes);
}

export function storage(root) {
  const sizes = [];
  for (const repeat of [0, 1, 16]) for (const policy of repeat === 0 ? ['empty'] : ['first', 'all']) {
    const path = join(root, `size-${repeat}-${policy}.sqlite`);
    const table = ledger(path);
    let count = 0, logical = 0;
    try {
      table.db.exec('BEGIN');
      for (let n = 0; repeat && n < 4096; n++) {
        const first = n % repeat === 0;
        if (policy === 'first' && !first) continue;
        const j = String(Math.floor(n / repeat)).padStart(36, '0');
        const id = n.toString(16).padStart(8, '0');
        table.put(j, id, first);
        count++;
        logical += Buffer.byteLength(JSON.stringify([j, id, Number(first)]));
      }
      table.db.exec('COMMIT');
      assert.equal(table.db.prepare('PRAGMA page_size').get().page_size, 4096);
      assert.equal(table.db.prepare('SELECT count(*) AS n FROM links').get().n, count);
      const pages = table.db.prepare('PRAGMA page_count').get().page_count;
      const bytes = statSync(path).size;
      assert.equal(bytes, 4096 * pages);
      sizes.push({ repeat, policy, count, logical, pages, bytes });
    } finally { table.close(); }
  }
  return sizes;
}
export function controls(root) {
  return { captureRefused: captureControls(root), readRefusedAtBoth: accessControls(),
    otherRefusals: ['sibling', 'missing', 'hidden', 'edited', 'provider_acl', 'journal_only'], sizes: storage(root) };
}
