import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { encodedBytes } from './i2-messages.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reader, fixture } from './i1-replay.mjs';
import { collection, matches, missingLines, positions, requests, searchPage } from './i2-access.mjs';
import { decide, probe, readSummary, searchSummary } from './i2-measure.mjs';

const term = 'riverside';
const filler = 'ordinary body line\n'.repeat(40);
const one = filler + 'a riverside note';
const two = 'riverside first\n' + filler + 'riverside second\nriverside second again\nother\nriverside end';
function setup(t, source, bodies) {
  const cwd = mkdtempSync(join(tmpdir(), 'i2-test-'));
  const doc = collection(source, bodies);
  t.after(() => { doc.store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, doc, catalog: new Map(doc.ids.map((id, i) => [id, bodies[i]])) };
}

test('one location per line; substring, case and occurrences are distinct concepts', () => {
  assert.deepEqual(matches('Riverside\nriverside riverside\nby_riverside\n\nriverside', term), [2, 3, 5]);
  assert.throws(() => matches(one, ''));
});
for (const source of ['M', 'J']) {
  test(`${source}: full native page retained; only a duplicated matching line costs extra addresses`, async t => {
    const { cwd, doc } = setup(t, source, [one, two, 'short riverside']);
    const page = await searchPage(doc, term, cwd);
    const { A, N, P, G } = page.screens;
    assert.equal(P.hits.length, 3);
    for (const [i, hit] of N.hits.entries()) {
      const { location, ...prior } = hit;
      assert.deepEqual(prior, P.hits[i]);
      if (hit.id === doc.ids[2]) assert.deepEqual(G.hits[i], prior);
      if (hit.id === doc.ids[0]) assert.deepEqual(A.hits[i], hit);
      if (hit.id === doc.ids[1]) {
        assert.deepEqual(positions(location), [1, 42, 43, 45]);
        assert.deepEqual(missingLines(hit), [42, 43, 45]);
        assert.deepEqual(G.hits[i].excerpts.map(([n]) => n), [42, 43, 45]);
        assert.deepEqual(requests(hit, 'lines').map(a => [a.offset, a.limit]), [[42, 2], [45, 1]]);
        assert.deepEqual(requests(hit, 'span'), [{ path: location.path, offset: 42, limit: 4 }]);
      }
    }
  });
  test(`${source}: exact locator cap is explicit and never silently implies completeness`, async t => {
    const body = 'riverside line\n'.repeat(21) + filler.trim();
    const { doc, cwd, catalog } = setup(t, source, [body]);
    const { row } = await probe(doc, term, cwd, catalog);
    assert.equal(row.target_lines, 21);
    assert.equal(row.listed_lines, 16);
    assert.equal(row.omitted_lines, 5);
    assert.equal(row.open.listed, 16);
    assert.equal(row.open.calls.lines, 0);
    assert.equal(readSummary([row]).break_even_G, null);
  });
  test(`${source}: no address for a token-only match or a short body`, async t => {
    const { doc, cwd } = setup(t, source, [filler + 'river side', 'river_side']);
    const { screens, bytes } = await searchPage(doc, 'river_side', cwd);
    assert.equal(screens.P.hits.length, 2);
    assert.deepEqual(screens.P, screens.G);
    assert.equal(bytes.P, bytes.N);
  });
  test(`${source}: word in a clipped long line cannot stand for the full line`, async t => {
    const { doc, cwd, catalog } = setup(t, source, [term + ' long'.repeat(180) + '\nend']);
    const { row } = await probe(doc, term, cwd, catalog);
    assert.equal(row.open.calls.lines, 1);
    assert.ok(!row.open.visible.P.has(1) && row.open.visible.lines.has(1));
    assert.equal(row.bytes.A, row.bytes.N);
  });
  test(`${source}: a reference from the wrong result, a cancelled caller or a deleted sibling cannot return a row`, async t => {
    const { doc, cwd } = setup(t, source, [one, two]);
    let actor = reader;
    const page = await searchPage(doc, term, cwd, { caller: () => actor });
    const [first, second] = page.screens.N.hits;
    const args = { path: first.location.path, offset: first.location.line, limit: 1 };
    assert.ok(await page.read(0, args));
    assert.equal(await page.read(1, args), undefined);
    assert.equal(await page.read(0, { ...args, path: second.location.path }), undefined);
    assert.equal(await page.read(0, args, () => { actor = undefined; }), undefined);
    actor = reader;
    assert.equal(await page.read(0, { path: args.path }, () => doc.store.deleteRecord(second.id, doc.owner)), undefined);
    assert.ok(!page.valid());
  });
  test(`${source}: after-lookup expiry and actor switches suppress the entire page`, async t => {
    const { cwd, doc } = setup(t, source, [one, two]);
    let actor = reader;
    const changed = await searchPage(doc, term, cwd, { caller: () => actor,
      beforeEmit: () => { actor = { ...reader, provider: 'other' }; } });
    assert.equal(changed, undefined);
    let now = 100;
    const shortTime = fixture(source, one, { now: () => now, until: 120 });
    try {
      assert.equal(await searchPage(shortTime, term, cwd, { beforeEmit: () => { now = 120; } }), undefined);
    } finally { shortTime.store.close(); }
  });
}
test('a no-result screen is still charged for the query but never enters an expansion pair', async t => {
  const { doc, cwd, catalog } = setup(t, 'M', [one]);
  const { row } = await probe(doc, 'absenttoken', cwd, catalog);
  const stats = searchSummary([row]);
  assert.equal(stats.no_location, 1);
  assert.equal(stats.N_P.total, 0);
  assert.ok(stats.bytes.P > 0);
  assert.equal(readSummary([row]).pairs, 0);
});
test('round-trip both local message encodings; grouping multiple reads affects Chat wrappers, not Responses', () => {
  const steps = [
    { name: 'memory_search', args: { query: '样本' }, text: JSON.stringify({ text: 'sample "one" 🪴' }) },
    { name: 'read', args: { path: 'one', offset: 1, limit: 2 }, text: 'line 1\nline 2' },
    { name: 'read', args: { path: 'one', offset: 6, limit: 1 }, text: 'line 6' },
  ];
  assert.ok(encodedBytes('chat', steps, true) < encodedBytes('chat', steps));
  assert.equal(encodedBytes('responses', steps, true), encodedBytes('responses', steps));
  assert.equal(encodedBytes('chat', steps.slice(0, 1), true), encodedBytes('chat', steps.slice(0, 1)));
});
test('archived groups add up; retained positions and the observed transfer reversal are separate findings', () => {
  const load = path => JSON.parse(readFileSync(new URL('../data/v1.10/' + path, import.meta.url)));
  const original = load('i2.json');
  const control = load('i2-controls.json');
  assert.deepEqual(decide(original.sources), original.decision);
  for (const [name, g] of Object.entries(original.sources)) {
    const { all, single, multiple } = control.sources[name];
    assert.equal(all.queries, single.queries + multiple.queries);
    assert.equal(all.reads, g.read.extra_calls.lines);
    assert.equal(g.search.all.listed_lines, g.search.all.target_lines);
    assert.equal(g.read.obtained.lines, g.read.matching_lines);
    for (const f of ['compact', 'chat', 'responses']) {
      for (const [k, bytes] of Object.entries(all[f].bytes)) {
        assert.equal(bytes, single[f].bytes[k] + multiple[f].bytes[k]);
      }
      assert.ok(single[f].lines_minus_G > 0 && multiple[f].lines_minus_G < 0);
    }
    assert.ok(all.compact.lines_minus_G < 0 && all.chat.lines_minus_G > 0 && all.responses.lines_minus_G > 0);
  }
});

test('one expensive maximum or risky opened view cannot be offset by the other source', () => {
  const arm = { complete: 1, old_only: 0, new_old_only: 0, lost: 0 };
  const sample = { search: { all: { queries: 20, addressed: 2, other_lines: 1, listed_lines: 3,
    target_lines: 3, omitted_lines: 0, N_A: { total: 129, max: 128 }, N_P: { total: 270 }, bytes: { P: 2900 } } },
    read: { pairs: 2 }, synthetic: { P: arm, N: arm, G: { ...arm, new_old_only: 1 }, lines: arm, span: arm } };
  const sources = { M: sample, J: structuredClone(sample) };
  assert.equal(decide(sources).addressing, 'OPTIONAL_ADDRESSING_ONLY');
  assert.equal(decide(sources).reading.G, 'STOP_AS_DEFAULT');
  sources.J.search.all.N_A.max++;
  assert.deepEqual(decide(sources).stop, ['J:max']);
  sources.M.search.all.target_lines++;
  assert.equal(decide(sources).addressing, 'HOLD_INVALID');
});
