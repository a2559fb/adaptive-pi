import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const expected = JSON.parse(readFileSync(new URL('../data/v1.10/env0.json', import.meta.url)));
function rerun(t, dirty = false) {
  const root = mkdtempSync(join(tmpdir(), 'env0-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (dirty) writeFileSync(join(root, 'AGENTS.md'), 'ambient fixture');
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'audit_env0.mjs')], {
    cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, ADAPTIVE_PI_MEMORY_MODE: 'off',
      ADAPTIVE_PI_PROMPT_MODE: 'off', ADAPTIVE_PI_ALLOWED_RESOURCES: 'ignored/fixture' },
    encoding: 'utf8', timeout: 100_000,
  });
  assert.deepEqual(readdirSync(root), dirty ? ['AGENTS.md'] : []);
  return result;
}

test('isolated replay from a foreign cwd ignores inherited settings; all projected fields reproduce', t => {
  const result = rerun(t);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data, { ...expected, versions: { ...expected.versions, node: process.version } });
  assert.doesNotMatch(result.stdout, /envfixture|fixture-only|citrinevalleyrecord|coralwheel|ochercomet|umberorbit|\/tmp\/|\/home\//);
  assert.equal(data.model_requests, 0);
  assert.equal(data.natural_continuations, 0);
  for (const { local_script: ledger } of [data, data.controls, data.context]) {
    assert.equal(ledger.paired_results, ledger.worker_calls + ledger.root_calls);
    assert.equal(ledger.script_frames, ledger.paired_results + ledger.root_sessions + ledger.worker_sessions);
  }
});

test('a pre-existing ancestor context file stops export and is not removed', t => {
  const result = rerun(t, true);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /choose a clean TMPDIR/);
  assert.equal(result.stdout, '');
});

test('old session present does not imply a complete new-session search hit', () => {
  const { P, J, original_units } = expected.historical_user;
  for (const x of [P, J]) assert.deepEqual(x.reopened_original, { head: true, tail: true });
  assert.equal(P.fresh_search.head.hits + P.fresh_search.tail.hits, 0);
  assert.ok(J.fresh_search.head.exact_prefix && J.fresh_search.head.head && !J.fresh_search.head.tail);
  assert.equal(J.fresh_search.tail.hits, 0);
  assert.ok(J.fresh_search.head.units < original_units);
  assert.equal(expected.term.hit_contains_word, false);
  assert.ok(expected.term.direct_id_works && expected.fresh.known_memory_read);
});

test('tool visibility, path visibility and persistence are distinct', () => {
  const { current, fresh, controls: { search } } = expected;
  assert.ok(current.listed_completed_without_id && current.accepted_returned_agent_id);
  assert.ok(current.modified_name_opens_parent && current.new_name_absent && current.patch_contains_both_edits);
  assert.ok(!fresh.listed_previous && !fresh.inspect_previous);
  assert.ok(fresh.known_patch_read && fresh.patch_via_resource_filter);
  assert.ok(search.default.hidden.patch && search.default.grep.patch);
  assert.ok(!search.ignored.hidden.patch && !search.ignored.grep.patch);
  for (const world of Object.values(search)) {
    assert.ok(world.note_by_id && world.patch_by_path && !world.ordinary.patch);
  }
});

test('the two-factor idle comparison measures declarations, not provider tokens', () => {
  const { idle, controls } = expected;
  const rows = new Map(controls.idle_grid.map(r => [`${r.memory}/${r.compute}`, r.bytes.first]));
  assert.equal(rows.size, 6);
  assert.deepEqual(idle.P, idle.P_after);
  assert.equal(rows.get('full/full'), idle.P.bytes.first);
  for (const compute of ['off', 'compact', 'full']) {
    assert.equal(rows.get(`full/${compute}`) - rows.get(`off/${compute}`), 2619);
  }
  assert.equal(rows.get('full/full') - rows.get('full/off'), 4453);
  assert.equal(rows.get('off/off') - idle.H.bytes.first, 655);
  assert.equal(controls.extra_builtins.bytes.first - idle.P.bytes.first, 2260);
});

test('filename and root loader controls are crossed in both worker modes, with no worker tool calls', () => {
  const { rows, local_script } = expected.context;
  assert.equal(rows.length, 8);
  assert.equal(local_script.worker_calls, 0);
  for (const file of ['GUIDE.md', 'AGENTS.md']) for (const defaults of [true, false]) {
    for (const mode of ['readonly', 'isolated']) {
      const pair = rows.filter(r => r.file === file && r.root_defaults === defaults && r.workspace === mode);
      assert.equal(pair.length, 1);
      const [{ root, worker }] = pair;
      assert.deepEqual(root, { system: Number(defaults && file === 'AGENTS.md'), messages: 0 });
      assert.deepEqual(worker, { system: Number(file === 'AGENTS.md'), messages: 0 });
    }
  }
});
