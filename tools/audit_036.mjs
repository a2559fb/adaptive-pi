// Offline only. Re-run the assertions rather than treating the input vectors as results.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(new URL(`../${path}`, import.meta.url));
const planFile = 'experiments/manifests/adaptive-pi-v1.1-memory-pilot.yaml';
const plan = parse(read(planFile).toString());
const casesFile = `experiments/manifests/${plan.acceptance_cases}`;
const cases = parse(read(casesFile).toString());
assert.equal(cases.execute, false);
assert.equal(plan.execute, false);
assert.equal(plan.batches.find(b => b.id === '036').expected_online_runs, 0);
const vectors = cases.cases.filter(c => c.stage === '036');
assert.deepEqual(vectors.map(v => v.id), Array.from({length: 20}, (_, i) => `V${String(i+1).padStart(2,'0')}`));
const tests = ['tests/memory-views.test.ts', 'tests/memory-views-host.test.ts'];
const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...tests], { cwd, encoding: 'utf8' });
if (result.error) throw result.error;
const lines = result.stdout.split('\n').filter(line => /^(not )?ok \d+ - 036/.test(line));
const rows = vectors.map(v => {
  const matches = lines.filter(line => line.includes(` - 036 ${v.id}: `));
  const pass = matches.length === 1 && /^ok /.test(matches[0]) && !/# (SKIP|TODO)/i.test(matches[0]);
  return { id: v.id, name: v.name, expected: v.expect, assertion_result: pass ? 'pass' : 'failed_or_missing' };
});
const adapters = ['openai-completions', 'openai-responses'].map(api => ({api,
  pass: lines.some(l => l.startsWith('ok ') && l.includes(` - 036 Pi host ${api}:`) && !/# (SKIP|TODO)/i.test(l))}));
const passed = result.status === 0 && rows.every(r => r.assertion_result === 'pass') && adapters.every(a => a.pass);
const hashes = {};
for (const name of [planFile, casesFile, 'src/memory/views.ts', 'src/adapters/memory-study.ts', ...tests]) {
  hashes[name] = createHash('sha256').update(read(name)).digest('hex');
}
console.log(JSON.stringify({batch: '036', online_runs: 0, online_authorized: false,
  source_sha256: hashes, passed, tests: lines.length, loopback_only: adapters, cases: rows}, null, 2));
if (!passed) {
  console.error('One or more offline assertions failed. Run node --test tests/memory-views*.test.ts for details.');
  process.exitCode = 1;
}
