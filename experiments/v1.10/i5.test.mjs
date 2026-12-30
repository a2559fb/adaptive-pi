import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { answer, guardControls, pathTo, scopedRead, treeMatrix, user } from './i5-tree.mjs';

const load = key => JSON.parse(readFileSync(new URL(`../data/v1.10/${key}.json`, import.meta.url)));
const archive = load('i5'), retry = load('i5-controls');
const allow = () => true;
function tree() {
  const m = SessionManager.inMemory();
  const x = m.appendMessage(user('question'));
  const l = m.appendMessage(answer('left'));
  m.branch(x);
  const r = m.appendMessage(answer('right'));
  const grant = { actor: 'host', provider: 'envfixture', session: m.getSessionId(), project: m.getCwd(),
    readerSession: 'later', end: l, until: 200, acl: 1, control: 1 };
  const live = actor => ({ actor, now: 100, cancelled: false, allow });
  return { m, x, l, r, grant, live };
}

test('all 84 positions and controls reproduce in a new directory with new SDK IDs', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'i5-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  assert.deepEqual(treeMatrix(cwd), archive.tree);
  assert.deepEqual(guardControls(cwd), archive.controls);
});
test('missing, broken, cyclic and duplicate paths are rejected before invoking SDK projection', () => {
  const a = { id: 'a', parentId: null }, b = { id: 'b', parentId: 'a' };
  assert.deepEqual(pathTo([a, b], 'b', allow), [a, b]);
  for (const entries of [[], [a], [b], [a, b, a], [b, { ...a, parentId: 'b' }], [{ ...b, parentId: 'b' }]]) {
    assert.equal(pathTo(entries, 'b', allow), undefined);
  }
  assert.equal(pathTo([a, b], 'b', id => id !== 'a'), undefined);
});
test('same occurrence, two replies; a changed grant does not silently switch branches', () => {
  const { m, x, l, r, grant, live } = tree();
  const right = { ...grant, end: r };
  assert.equal(scopedRead(m, grant, x, () => live(grant))[2].text, 'left');
  assert.equal(scopedRead(m, right, x, () => live(right))[2].text, 'right');
  assert.equal(scopedRead(m, right, l, () => live(right)), undefined);
  let actor = grant;
  assert.equal(scopedRead(m, grant, x, () => live(actor), () => { actor = right; }), undefined);
});
test('an edited or hidden message must not fall back to sourceEntry.message', () => {
  const { m, x, r, grant, live } = tree();
  const edit = { ...grant, end: m.appendContextEdit(r, { content: 'updated' }) };
  assert.equal(scopedRead(m, edit, x, () => live(edit))[2].text, 'updated');
  const hide = { ...grant, end: m.appendContextEdit(r, null) };
  assert.equal(scopedRead(m, hide, x, () => live(hide))[2], null);
  assert.equal(scopedRead(m, hide, r, () => live(hide)), undefined);
  assert.equal(scopedRead(m, edit, r, () => live(hide)), undefined);
});
test('only the requested triple is delivered, adjacent users are not turned into replies', () => {
  const { m, r, grant, live } = tree();
  m.appendContextEdit(r, null);
  const u = m.appendMessage(user('another question'));
  m.appendMessage(answer('next'));
  const g = { ...grant, end: m.appendMessage(user('later')) };
  const packet = scopedRead(m, g, u, () => live(g));
  assert.deepEqual(packet.map(e => e.role), ['user', 'user', 'assistant']);
  assert.deepEqual(packet.map(e => e.text), ['question', 'another question', 'next']);
});
test('reject unknown, expired or cancelled grants without looking up a different branch', () => {
  const { m, grant, x, live } = tree();
  for (const change of [{ end: 'not-an-entry' }, { provider: '' }, { session: 'other' }, { until: NaN }, { until: 100 }]) {
    const g = { ...grant, ...change };
    assert.equal(scopedRead(m, g, x, () => live(g)), undefined);
  }
  assert.equal(scopedRead(m, grant, x, () => ({ ...live(grant), cancelled: true })), undefined);
});
test('all stopping conditions present; abort and unfinished streams are not completion', () => {
  assert.ok(archive.independent_file_check);
  assert.equal(archive.stops.length, 20);
  for (const mode of ['off', 'indexed']) for (const prefix of ['fresh', 'seeded']) {
    const rows = archive.stops.filter(r => r.mode === mode && r.prefix === prefix);
    assert.deepEqual(rows.map(r => r.stop), ['before', 'user_end', 'stream', 'abort', 'complete']);
    assert.deepEqual(rows.map(r => r.reply), ['absent', 'absent', 'absent', 'aborted', 'stop']);
    assert.deepEqual(rows.map(r => r.user), [false, false, true, true, true]);
    assert.ok(rows.every(r => r.user === r.projected_user && r.journal === (mode === 'indexed')));
  }
});
test('a unique same-text match can be a new occurrence that did not exist when indexed', () => {
  const ids = new Set();
  for (const r of retry.rows) {
    ids.add(`${r.stop}:${r.sequence}`);
    assert.ok(r.same_record && r.old_readable);
    assert.equal(r.before, Number(!['before', 'user_end'].includes(r.stop)));
    assert.equal(r.recent, Number(r.sequence.includes('A')));
    assert.equal(r.before + r.recent, r.candidates);
  }
  assert.equal(ids.size, 15);
  assert.equal(retry.rows.filter(r => r.candidates === 1 && r.recent === 1).length, retry.unique_later_only);
  assert.equal(retry.unique_later_only, 4);
});
test('both experiments still reference the preregistered inputs and unchanged implementations', () => {
  for (const data of [archive, retry]) for (const [path, sha] of Object.entries(data.hashes)) {
    const file = new URL('../../' + path, import.meta.url);
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), sha);
  }
});
