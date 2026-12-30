import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../../src/memory/store.ts';
import { MemoryRetrieval } from '../../src/memory/retrieval.ts';
import { material, occurrences, prompts } from './i4-samples.mjs';
import { registeredHash } from './i4-sources.mjs';

const read = key => readFileSync(new URL(`../data/v1.10/${key}.json`, import.meta.url), 'utf8');
const first = JSON.parse(read('i4'));
for (const [script, key] of [['audit_i4', 'i4'], ['audit_i4_controls', 'i4-controls']]) {
  test(`${key}: replay byte-for-byte from a foreign cwd and clean scratch data`, t => {
    const cwd = mkdtempSync(join(tmpdir(), 'i4-test-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const out = execFileSync(process.execPath, [join(import.meta.dirname, `${script}.mjs`)], { cwd,
      env: { PATH: '/usr/bin:/bin', TMPDIR: cwd, HOME: cwd, ADAPTIVE_PI_JOURNAL_MODE: 'refs' },
      timeout: 120000, encoding: 'utf8' });
    assert.equal(out, read(key));
    assert.deepEqual(readdirSync(cwd), []);
  });
}

test('first, next and tail differences occupy disjoint bytes and only the last is beyond indexed Journal', () => {
  const base = material();
  for (const n of [1, 17, 96]) {
    const text = material(n);
    assert.equal(text.length, base.length);
    assert.deepEqual([...text].flatMap((c, i) => c !== base[i] ? [i] : []), [57 * n - 2]);
  }
  assert.equal(new Set(prompts(false).map(s => s.slice(0, 3997))).size, 3);
  assert.equal(new Set(prompts(true).map(s => s.slice(0, 3997))).size, 1);
});
for (const s of ['F', 'A', 'M', 'J']) {
  test(`${s}: same initial and final projections can hide a different original continuation`, () => {
    const { H, N, T, R } = first.sources[s];
    assert.equal(H.same_as_stable.first, false);
    assert.ok(N.same_as_stable.first && N.same_as_stable.reads && N.same_as_stable.after && N.same_as_stable.continuation);
    assert.ok(!N.original_line_preserved && !N.same_as_stable.read);
    assert.ok(T.original_line_preserved && !T.original_text_preserved);
    assert.equal(T.same_as_stable.priorBody, s === 'J');
    assert.ok(Object.values(R.same_as_stable).every(Boolean));
  });
}

test('a storage digest is not an authority to read the artifact index', () => {
  const grant = { project: 'fixture', provider: 'local', artifact: 'earlier', allowed: true };
  const db = { prepare: () => assert.fail('unauthorized query') };
  for (const change of [{ project: 'other' }, { provider: 'remote' }, { artifact: 'other' }, { allowed: false }]) {
    assert.equal(registeredHash(db, { ...grant, ...change }), undefined);
  }
});
test('a digest can apply to several user occurrences and cannot unlock the original messages', t => {
  const store = new MemoryStore(':memory:');
  t.after(() => store.close());
  const grant = { project: 'fixture', session: 'old', role: 'user', allowed: true };
  const entry = store.journal.append({ projectId: grant.project, sessionId: grant.session, messageRef: 'msg',
    sourceActor: 'user', rawText: 'same', allowedProviders: ['local'] }, 'indexed');
  const reader = { projectId: grant.project, actorType: 'model', provider: 'local' };
  const r = new MemoryRetrieval(store);
  const record = r.read('journal:' + entry.id, reader).record;
  assert.throws(() => r.read(record.id, { ...reader, provider: 'elsewhere' }));
  const history = { project: grant.project, session: grant.session, items: [
    { role: 'user', text: 'same' }, { role: 'user', text: 'other' }, { role: 'assistant', text: 'same' }, { role: 'user', text: ' same ' },
  ] };
  assert.deepEqual(occurrences(grant, history, record), [0, 3]);
  assert.deepEqual(occurrences(grant, { ...history, items: [] }, record), []);
  assert.equal(occurrences(grant, { ...history, session: 'different' }, record), undefined);
  assert.equal(occurrences({ ...grant, allowed: false }, history, record), undefined);
});
test('evidence reports explicit change even when head text returns to the starting value', () => {
  for (const k of ['same', 'restored']) {
    const r = first.revisions[k];
    assert.ok(r.same_head_text && !r.same_revision && r.assessment === 'changed');
  }
  for (const k of ['restricted', 'expire', 'delete', 'fork']) assert.deepEqual(first.revisions[k], { assessment: 'undisclosed' });
});
test('an explicit entry reference fixes distinct contents but not repeated occurrences', () => {
  const { rows } = JSON.parse(read('i4-controls'));
  assert.equal(rows.length, 8);
  for (const r of rows) {
    assert.equal(r.timing.before.user, 0);
    assert.equal(r.timing.turn_end.user, r.turns);
    assert.equal(r.default.exact, 0);
    assert.equal(r.explicit.exact, r.repeat ? r.turns - 1 : r.turns);
    assert.equal(r.explicit.content_refs, r.default.content_refs);
    if (r.reopen) assert.equal(r.default.message_refs, 1);
  }
});
