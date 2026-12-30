import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { answer, user } from './i5-tree.mjs';
import { hash, inspect, ledger, unchanged } from './i6-link.mjs';
import { controls } from './i6-controls.mjs';

const report = JSON.parse(readFileSync(new URL('../data/v1.10/i6.json', import.meta.url)));
const tmp = t => {
  const root = mkdtempSync(join(tmpdir(), 'i6-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const body = 'first';
const message = () => user([{ type: 'text', text: body }]);
function fixture(t) {
  const root = tmp(t);
  const m = SessionManager.create(root, join(root, 'sessions'));
  const base = m.appendMessage(answer('prefix'));
  const msg = message();
  const token = { base, file: m.getSessionFile(), cwd: m.getCwd(), session: m.getSessionId(),
    object: new WeakSet([msg]), contentHash: hash(body).slice(0, 32) };
  return { m, token, msg };
}

test('one of two same-text objects, not necessarily the most recent, is the target', t => {
  const { m, token, msg } = fixture(t);
  const first = m.appendMessage(msg);
  const next = m.appendMessage(message());
  const r = inspect(m, token, [structuredClone(msg)]);
  assert.deepEqual(r, { reads: 2, baseChecked: true, P: first, L: next, U: null, E: false });
  assert.equal(inspect(m, token, [msg]).E, true);
});
test('a different object with an identical body cannot consume a pending event', t => {
  const { m, token, msg } = fixture(t);
  const other = m.appendMessage(structuredClone(msg));
  const result = inspect(m, token);
  assert.equal(result.U, other);
  assert.equal(result.P, null);
});
test('the same object in prior history or another branch is not a new event', t => {
  const { m, token, msg } = fixture(t);
  const first = m.appendMessage(msg);
  m.appendMessage(answer('branch one'));
  assert.equal(inspect(m, { ...token, base: first }).P, null);
  m.branch(token.base);
  m.appendMessage(message());
  assert.equal(inspect(m, token).P, null);
});
test('post-reopen objects do not revive a lost pending link', t => {
  const { m, token, msg } = fixture(t);
  const first = m.appendMessage(msg);
  assert.equal(inspect(m, token).P, first);
  const reopened = SessionManager.open(token.file, m.getSessionDir(), m.getCwd());
  const r = inspect(reopened, token);
  assert.equal(r.P, null);
  assert.equal(r.U, first);
});
test('body validation is a veto, not an identity or a multimodal matcher', t => {
  const { m, token, msg } = fixture(t);
  assert.equal(unchanged(msg, token.contentHash), true);
  msg.content[0].text = 'changed';
  m.appendMessage(msg);
  assert.equal(inspect(m, token).P, null);
  for (const v of [user(body), { ...message(), role: 'assistant' }, user([...message().content, { type: 'image' }])]) {
    assert.equal(unchanged(v, token.contentHash), false);
  }
});
test('one origin at most, no automatic promotion of another occurrence', t => {
  const db = ledger(':memory:');
  t.after(() => db.close());
  db.put('row', 'retry', false);
  assert.equal(db.entries('row')[0].origin, 0);
  assert.throws(() => db.put('row', 'retry', true), /UNIQUE/);
  db.put('row', 'original', true);
  assert.throws(() => db.put('row', 'another', true), /UNIQUE/);
  db.db.exec('DELETE FROM links WHERE origin = 1');
  assert.deepEqual(db.entries('row').map(v => v.origin), [0]);
  assert.deepEqual(db.db.prepare('PRAGMA table_info(links)').all().map(r => r.name), ['journal', 'entry', 'origin']);
});
test('all refusals and storage measurements reproduce on new files', t => {
  const data = controls(tmp(t));
  assert.deepEqual(data, report.controls);
  assert.equal(data.captureRefused.length, 10);
  assert.equal(data.readRefusedAtBoth.length, 18);
  assert.equal(data.otherRefusals.length, 6);
});
test('unmodified paired host projections, no ledger in off, separate queue and initial input', () => {
  assert.equal(report.matching_pairs, 24);
  assert.equal(report.normal.filter(row => row.sameSystem).length, 24);
  const off = report.normal.filter(row => row.mode === 'off');
  assert.equal(off.length, 8);
  assert.ok(off.every(r => !r.groups && !r.writes && r.scores.length === 0));
  for (const row of report.normal.filter(row => row.mode !== 'off')) {
    if (['steer', 'follow'].includes(row.script)) {
      assert.equal(row.users, 2);
      assert.equal(row.writes, 1);
      assert.equal(row.scores.length, 1);
    }
    if (row.script === 'fork') assert.equal(row.branchChecks, 2);
    if (row.script === 'change') assert.equal(row.writes, 0);
    for (const s of row.scores) {
      assert.equal(s.P, s.eligible ? 'exact' : 'held');
      assert.equal(s.T, s.P);
      assert.equal(s.L, row.script === 'steer' ? 'wrong' : s.P);
      assert.equal(s.U, row.script === 'steer' ? 'miss' : s.P);
    }
  }
});
test('the two-store gap survives restart and is not healed by text equality', () => {
  for (const [n, row] of report.stops.entries()) {
    const later = report.retry[n];
    assert.equal(later.oldOrigin, row.oldOrigin);
    assert.equal(later.oldAppearances, row.oldAppearances + 1);
    assert.deepEqual(later.scores.map(s => s.first), [true, true, false]);
    assert.deepEqual(later.scores.slice(1).map(s => s.P), ['exact', 'exact']);
    if (row.script === 'gap') {
      assert.ok(row.firstUser && !row.oldOrigin);
      assert.equal(later.scores[0].P, 'miss');
    }
  }
  assert.equal(report.retry.filter(r => !r.oldOrigin && r.oldAppearances === 1).length, 6);
});
test('both registration times are distinct from assistant completion', () => {
  const seen = report.stops.filter(row => row.firstUser);
  assert.equal(seen.length, 10);
  assert.equal(seen.filter(row => row.scores[0].P === 'exact').length, 8);
  assert.equal(seen.filter(row => row.scores[0].T === 'exact').length, 4);
  assert.equal(seen.filter(row => row.firstReply === 'stop').length, 2);
  assert.equal(report.decision.timeline, 'STOP_INCOMPLETE');
});
test('bound files intact; public rows contain no fixture identities or bodies', () => {
  for (const [name, expected] of Object.entries(report.hashes)) {
    assert.equal(hash(readFileSync(new URL('../../' + name, import.meta.url))), expected);
  }
  const data = JSON.stringify([report.normal, report.stops, report.retry]);
  assert.doesNotMatch(data, /opalharbor|sageforest|[0-9a-f]{8}|\.jsonl|\.sqlite/i);
  assert.equal(report.model_requests, 0);
  assert.equal(report.production_change, false);
});
