import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { covers, lineReference, projectSnippet } from './i1-display.mjs';
import { fixture, reader, replay, search } from './i1-replay.mjs';
import { sections, synthetic } from './i1-samples.mjs';
import { screen } from './i1-score.mjs';

const text = 'excerpt\n'.repeat(100) + 'needle\nnext text\nlast line';
function prep(t, source, body = text, options) {
  const cwd = mkdtempSync(join(tmpdir(), 'i1-check-'));
  const doc = fixture(source, body, options);
  t.after(() => { doc.store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { doc, cwd };
}

test('omission markers and a stitched gap never count as visible source text', () => {
  const prefix = text.slice(0, 317) + '...';
  const s = projectSnippet(text, 'needle', prefix, 320, 'S');
  assert.equal(s.spans.length, 2);
  assert.ok(s.snippet.includes('needle') && s.snippet.length <= 320);
  assert.ok(!covers(s.spans, [119, 810]));
  assert.throws(() => projectSnippet(text, 'needle', 'made up', 320, 'S'));
});
test('literal windows preserve surrogate pairs at all three edges for both source budgets', () => {
  for (const cap of [320, 520]) for (const arm of ['W', 'S']) for (let shift = 0; shift <= 3; shift++) {
    const body = 'x'.repeat(119) + '🪴'.repeat(320) + 'y'.repeat(shift) + 'needle' + '🌲'.repeat(300);
    const view = projectSnippet(body, 'needle', body.slice(0, cap - 3) + '...', cap, arm);
    assert.ok(view.snippet.isWellFormed() && view.snippet.length <= cap && view.snippet.includes('needle'));
  }
});
test('the literal locator does not skip an earlier decoy to chase a scoring label', () => {
  const body = 'needle\n' + text;
  const prefix = body.slice(0, 317) + '...';
  for (const arm of ['W', 'S']) assert.equal(projectSnippet(body, 'needle', prefix, 320, arm).snippet, prefix);
});
test('section filter preserves title and first occurrence order, with boundary and stopword controls', () => {
  const block = '### Sample\n`code_word` `with` `alpha` `code_word`\n';
  const parts = sections('lead\n' + block.padEnd(600, 'x') + '\n' + block.padEnd(3801, 'x'));
  assert.equal(parts.length, 1);
  assert.ok(parts[0].body.startsWith('### Sample'));
  assert.deepEqual(parts[0].queries, ['code_word', 'alpha']);
});
for (const source of ['M', 'J']) {
  test(`${source}: actual tool output carries the requested line and bills the extra address`, async t => {
    const { doc, cwd } = prep(t, source);
    const row = await replay(doc, { query: 'needle', body: text, required: [101, 102] }, cwd);
    assert.ok(row.hit && row.eligible && row.same_body && !row.P.literal && row.W.literal && row.S.literal);
    assert.ok(row.P.first && !row.W.first && row.S.first && row.R2.complete && row.F.complete);
    assert.ok(row.address_cost > 0 && row.R2.bytes > row.P.bytes + row.address_cost && row.R8.bytes > row.R2.bytes);
  });
  test(`${source}: endpoints outside a requested interval cannot be counted from the continuation hint`, async t => {
    const sample = [...synthetic()].find(s => s.layout === 'remote');
    const { doc, cwd } = prep(t, source, sample.body);
    const row = await replay(doc, sample, cwd);
    assert.ok(row.F.complete && !row.F.old_only);
    assert.ok(!row.P.old_only && !row.P.complete);
    for (const arm of ['W', 'S', 'R2', 'R8']) assert.ok(row[arm].old_only && !row[arm].complete);
  });
  test(`${source}: removing the active caller at cancellation suppresses the pending return`, async t => {
    const { doc, cwd } = prep(t, source);
    const { current } = await search(doc, 'needle');
    const controller = new AbortController();
    const caller = () => controller.signal.aborted ? undefined : reader;
    const ref = lineReference({ current, caller, cwd, query: 'needle', cap: doc.cap });
    const result = await ref.open({ path: ref.address.path, offset: 101, limit: 1 }, () => controller.abort());
    assert.ok(controller.signal.aborted);
    assert.equal(result, undefined);
  });
  test(`${source}: path aliases, invalid ranges and switched callers cannot reuse a reference`, async t => {
    const { doc, cwd } = prep(t, source);
    const { current } = await search(doc, 'needle');
    let access = { ...reader };
    const ref = lineReference({ current, caller: () => access, cwd, query: 'needle', cap: doc.cap });
    const args = { path: ref.address.path, offset: ref.address.line, limit: 1 };
    assert.equal(ref.address.line, 101);
    assert.equal((await ref.open(args)).text.split('\n')[0], 'needle');
    for (const patch of [{ offset: 0 }, { offset: 104 }, { limit: 1.1 }, { path: './' + args.path }, { path: 'guide.txt' }]) {
      assert.equal(await ref.open({ ...args, ...patch }), undefined);
    }
    for (const key of ['provider', 'projectId', 'sessionId', 'actorId']) {
      access = { ...reader, [key]: 'other' };
      assert.equal(await ref.open(args), undefined);
    }
    access = { ...reader };
    assert.equal(await ref.open(args, () => { access = { ...reader, provider: undefined }; }), undefined);
  });
  test(`${source}: expiry between read and emission and deletion with same-ID reuse suppress results`, async t => {
    let now = 100;
    for (const change of ['expiry', 'replace']) {
      now = 100;
      const { doc, cwd } = prep(t, source, text, { now: () => now, until: 200 });
      const { current } = await search(doc, 'needle');
      const ref = lineReference({ current, caller: () => reader, cwd, query: 'needle', cap: doc.cap });
      let changed = false;
      const response = await ref.open({ path: ref.address.path, offset: 101, limit: 1 }, () => {
        if (change === 'expiry') now = 200;
        else {
          assert.ok(doc.store.deleteRecord(doc.id, doc.owner));
          assert.equal(doc.write(text + ' replaced'), doc.id);
        }
        changed = true;
      });
      assert.ok(changed);
      assert.equal(response, undefined);
      assert.equal(current(reader), undefined);
    }
  });
}
test('full and partial reads use the same pairs; every archive decision follows the recorded losses', () => {
  const data = name => JSON.parse(readFileSync(new URL('../data/v1.10/' + name, import.meta.url)));
  const { sources, decisions } = data('i1.json');
  const controls = data('i1-controls.json');
  for (const arm of ['W', 'S', 'R2', 'R8']) {
    assert.deepEqual(decisions[arm], screen(sources, arm));
    assert.equal(decisions[arm].decision, 'STOP_AS_LOSSLESS_REPLACEMENT');
  }
  for (const source of ['M', 'J']) {
    const { documents, synthetic } = sources[source];
    const { total, files } = controls.sources[source];
    assert.equal(total.pairs, documents.searches);
    assert.equal(total.pairs, Object.values(files).reduce((n, f) => n + f.pairs, 0));
    assert.equal(total.coverage.D.all, total.repeated);
    assert.ok(synthetic.R8.old_only.gain > 0);
    for (const arm of ['F', 'R2', 'R8']) {
      assert.equal(total.bytes[arm], documents[arm].bytes);
      assert.equal(total.bytes[arm], Object.values(files).reduce((n, f) => n + f.bytes[arm], 0));
    }
  }
});
test('one new unqualified old line blocks promotion even with more hits and low bytes', () => {
  const paired = { pairs: 48, searches: 48, misses: 0, normalized_or_clipped: 0 };
  const base = { synthetic: { ...paired, R2: { complete: { loss: 0 }, old_only: { gain: 0 } } },
    documents: { ...paired, P: { neighborhood: { visible: 10 } }, F: { bytes: 100 },
      R2: { first: { loss: 0 }, neighborhood: { visible: 20 }, bytes: 60 } } };
  const groups = { M: base, J: structuredClone(base) };
  assert.equal(screen(groups, 'R2').decision, 'PROPOSE_INDEPENDENT_REPLICATION');
  groups.J.synthetic.R2.old_only.gain++;
  assert.deepEqual(screen(groups, 'R2').reasons, ['J:new_old_only']);
  groups.M.documents.pairs--;
  assert.equal(screen(groups, 'R2').decision, 'HOLD_INCOMPLETE_PAIRING');
});
