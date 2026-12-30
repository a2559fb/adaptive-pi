import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reader } from './i1-replay.mjs';
import { collection } from './i2-access.mjs';
import { artifacts, boundaries, collisions, reopened, setup } from './i3-controls.mjs';
import { decide } from './i3-measure.mjs';
import { observeAppends, registry } from './i3-view.mjs';

function scratch(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'i3-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
for (const s of ['M', 'J']) {
  test(`${s}: all changes applied before search emission, before either lookup, and before either return`, async t => {
    const result = await boundaries(s, scratch(t));
    const n = s === 'M' ? 21 : 17;
    assert.deepEqual(result.rejected, { search_emit: n, before_open: n * 2, read_emit: n * 2 });
  });
  test(`${s}: native filename vs memory id, two simultaneously live views, mixed arguments`, async t => {
    const result = await collisions(s, scratch(t));
    assert.ok(Object.values(result).every(Boolean));
  });
  test(`${s}: a fresh connection may reuse both the label and the id without the old text`, t => {
    assert.deepEqual(reopened(s, scratch(t)), { same_id: true, same_local_generation: true, different_content: true });
  });
  test(`${s}: no implied current page; separate registries, cancellation and retirement`, async t => {
    const cwd = scratch(t), a = setup(s, cwd), b = setup(s, cwd);
    try {
      const old = a.issue(), newer = a.issue(), other = b.issue();
      for (const arm of ['O', 'V']) {
        const input = a.args(old, arm);
        assert.equal(await a.open(input), 'violetfield');
        assert.equal(await b.open(input), undefined);
        assert.equal(await a.open(b.args(other, arm)), undefined);
        const ctl = new AbortController();
        assert.equal(await a.open(input, { signal: ctl.signal, beforeEmit: () => ctl.abort() }), undefined);
        assert.equal(await a.open(input), 'violetfield');
      }
      assert.equal(await a.open(a.args(old, 'V'), { beforeEmit: () => old.release() }), undefined);
      assert.equal(await a.open(a.args(newer, 'V')), 'violetfield');
      a.monitor.close();
      assert.equal(await a.open(a.args(newer, 'V')), undefined);
    } finally { a.close(); b.close(); }
  });
  test(`${s}: losing access to a sibling without a clock or generation change suppresses the text`, async t => {
    const f = setup(s, scratch(t));
    try {
      const p = f.issue(), stamp = f.monitor.stamp();
      const saved = f.retrieval.read.bind(f.retrieval);
      const revoke = () => {
        f.retrieval.read = (id, access) => {
          if (id === f.second) throw new Error('not authorized');
          return saved(id, access);
        };
      };
      assert.equal(await f.open(f.args(p, 'V'), { beforeEmit: revoke }), undefined);
      assert.equal(await f.open(f.args(p, 'O')), undefined);
      assert.deepEqual(f.monitor.stamp(), stamp);
      assert.equal(f.issue(), undefined);
    } finally { f.close(); }
  });
  test(`${s}: no stale result screen can acquire a new view; duplicate and token-only results stay distinct`, async t => {
    const cwd = scratch(t);
    const doc = collection(s, ['background\n'.repeat(80) + 'near bank', 'near_bank']);
    const monitor = observeAppends(doc.store);
    try {
      const api = registry(doc, monitor, () => reader, cwd);
      const start = monitor.stamp();
      const { data } = await doc.invoke('memory_search', { query: 'near_bank' });
      assert.equal(data.hits.length, 2);
      const p = api.issue(data, 'near_bank', start);
      for (const screen of Object.values(p.screens)) assert.deepEqual(screen, data);
      assert.equal(api.issue({ ...data, hits: [data.hits[0], data.hits[0]] }, 'near_bank', start), undefined);
      doc.store.write({ kind: 'semantic', content: 'additional' }, doc.owner);
      assert.equal(api.issue(data, 'near_bank', start), undefined);
      assert.equal(api.issue(data, 'near_bank', monitor.stamp()), undefined);
    } finally { monitor.close(); doc.store.close(); }
  });
}

test('native frame-spacing control replays from a clean foreign cwd and leaves no databases', t => {
  const cwd = scratch(t);
  const path = join(import.meta.dirname, 'audit_i3_controls.mjs');
  const expected = readFileSync(new URL('../data/v1.10/i3-controls.json', import.meta.url), 'utf8');
  const observed = execFileSync(process.execPath, [path], { cwd, encoding: 'utf8', timeout: 95000,
    env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, ADAPTIVE_PI_TELEMETRY_INDEX: '0' } });
  assert.equal(observed, expected);
  assert.ok(JSON.parse(observed).replicated);
  assert.deepEqual(readdirSync(cwd), []);
});

test('in the frozen host cohort the native full read survives where the strict binding did not', () => {
  const data = JSON.parse(readFileSync(new URL('../data/v1.10/i3.json', import.meta.url)));
  assert.deepEqual(decide(data.host, data.sources), data.decision);
  const { counts, rows } = data.host;
  const on = rows.filter(r => r.telemetry_index).flatMap(r => r.edges);
  assert.equal(on.length, 6);
  assert.ok(on.every(e => e.root === 1 && !e.strict && e.witnessed && e.both_ranges));
  assert.equal(counts.native_reads, rows.length * 3);
  assert.equal(counts.fresh_session_reads, rows.length);
  assert.equal(counts.receipts, counts.actions);
});

test('same-name patch history does not make the previous path a stable version', async t => {
  assert.deepEqual(await artifacts(scratch(t)), { old_path_reads_new_bytes: true,
    original_metadata_in_first_store: true, id_resolves_after_new_store: false });
});
test('unaccounted revision cannot be paid off by a subsequent insert or a deduplicated journal entry', async t => {
  const f = setup('J', scratch(t));
  try {
    const p = f.issue(), a = f.args(p, 'O');
    f.put('deduplicated entry', 'other-id');
    f.put('deduplicated entry', 'another-id');
    assert.equal(f.monitor.stamp().journal, 1);
    assert.equal(await f.open(a), 'violetfield');
    f.store.bumpIndexRevision();
    f.put('additional row', 'another-id');
    assert.equal(await f.open(a), undefined);
  } finally { f.close(); }
});
test('a failed read, size overrun, and single positive transfer difference each block the respective claim', () => {
  const host = { rows: [{ telemetry_index: true, edges: [{ strict: false, witnessed: true, both_ranges: true }] }],
    idle: { native: { tools: 1, first: 1 }, extended: { tools: 1, first: 1025 } } };
  const series = () => Object.fromEntries(['chat', 'compact', 'responses'].map(k => [k, {
    search: { V_minus_O: -10 }, lines: { V_minus_O: 0 },
  }]));
  const source = { M: { all: series() }, J: { all: series() } };
  assert.equal(decide(host, source).id_reuse, 'STABLE_BYTE_REDUCTION');
  host.idle.extended.first++;
  host.rows[0].edges[0].both_ranges = false;
  source.J.all.responses.lines.V_minus_O = 1;
  assert.deepEqual(decide(host, source), { strict: 'STOP_GLOBAL_EQUALITY', witnessed: 'STOP',
    id_reuse: 'NO_STABLE_REDUCTION', interface: 'STOP_SIZE' });
});
