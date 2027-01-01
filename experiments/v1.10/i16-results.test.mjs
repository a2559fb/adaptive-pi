import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digest, project, schedule, target } from './i16-project.mjs';

const packet = JSON.parse(readFileSync(new URL('../data/v1.10/i16.json', import.meta.url)));
const { cases } = JSON.parse(readFileSync(new URL('./i16-cases.json', import.meta.url)));
const rows = packet.rows;
const source = { F: 'files', H: 'history', O: 'outputs', '*': 'all' };
const model = { provider: 'lab', id: target, api: 'openai-responses' };
const sum = xs => xs.reduce((a, b) => a+b, 0);
const coded = row => row.frames[0].calls.map(s => [...s].map(x => source[x]));
const frame = (cell, prior) => {
  const owner = {};
  return project(cell, 'native', owner, () => true).frame(owner, prior, model).expected;
};

// A separate implementation of the actual acceptance operations, without Python grading labels.
function accepted(row) {
  if (!row.choice) return false;
  const f = cases[row.cell[0]];
  const [a, b] = Object.values(f.choices).map((xs, i) => xs[row.choice[i]]);
  let result;
  switch (f.id) {
    case 'Beacon': result = ['p,,r', ',q,'].map(s => (a === 'drop' ? s.split(',').filter(Boolean).join(',') : s) +
      (b === 'LF' ? '\n' : '\r\n')); break;
    case 'Flint': result = [b+'/'+a, ...['one', 'two'].map(name => `${b}/${name}.${a === 'index' ? 'idx' : 'json'}`)]; break;
    case 'Juniper': result = Array.from({ length: 30/b+1 }, (_, n) => `${a}:${n*b}`); break;
    case 'Mica': result = [b, 5*a+b, 11*a+b]; break;
    case 'Lumen': result = Array.from({ length: 4 }, (_, i) =>
      ((a === 'fr') !== Boolean(i&1)) && ((b === 1) !== Boolean(i&2)) ? 'FAIL' : 'PASS'); break;
    case 'Reed': result = b === 32 ? [a+':17'] : [a+':8', a+':8', a+':1']; break;
    case 'Dune': result = [1025, 2048, 2049].map(n => n <= a); break;
    case 'Birch': result = ['A ', 'a', ' A'].map(s => {
      const k = b === 'strip' ? s.trim() : s;
      return a === 'lower' ? k.toLowerCase() : k;
    }); break;
    default: throw Error('unknown project');
  }
  return JSON.stringify(result) === JSON.stringify(f.accept);
}

test('the continuation check is independent of the 28 task starts', () => {
  for (const [path, hash] of Object.entries(packet.hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+path, import.meta.url))), hash);
  }
  assert.equal(packet.gate.frames.length, 1);
  assert.equal(packet.gate.frames[0].usage[4], 401);
  assert.deepEqual(rows.map(r => r.cell), schedule().map(c => [c.p, c.place, c.arm]));
  assert.equal(rows.length, 28);
  assert.equal(packet.projects, 8);
  assert.ok(rows.every(r => r.frames.length === 2));
  assert.equal(packet.natural_tasks, 0);
  assert.equal(packet.astra_requests, 0);
});

test('independent deployment checks and incomplete output accounting', () => {
  for (const r of rows) assert.equal(accepted(r), r.passed);
  const rejected = rows.filter(r => !r.passed);
  assert.equal(rejected.length, 10);
  assert.equal(rejected.filter(r => r.outcome === 'invalid' && r.choice === null).length, 9);
  assert.deepEqual(rejected.filter(r => r.choice).map(r => r.cell), [[1, 'M', 'S']]);
});

test('reconstruct application inputs and compare the actual information delivered', () => {
  const bodies = rows.map((r, i) => {
    const cell = schedule()[i];
    assert.equal(Buffer.byteLength(JSON.stringify(frame(cell, []))), r.frames[0].bytes);
    const body = frame(cell, [coded(r)]);
    assert.equal(Buffer.byteLength(JSON.stringify(body)), r.frames[1].bytes);
    return body.input.at(-1).output;
  });
  assert.equal(rows.filter((_, i) => !(i%2) && bodies[i] === bodies[i+1]).length, 10);
  assert.equal(bodies[18], bodies[19]); // Birch, different delivery status despite identical returned data
  assert.ok(!('outputs' in JSON.parse(bodies[6])) && 'outputs' in JSON.parse(bodies[7]));
  assert.deepEqual(packet.result.gain, [[1, 'M']]);
  assert.deepEqual(packet.result.loss, [[7, 'C']]);
});

test('cache, non-cached totals and directory estimates count each execution once', () => {
  for (const arm of 'SU') {
    const group = rows.filter(r => r.cell[2] === arm);
    const frames = group.flatMap(r => r.frames);
    const agg = packet.result.arms[arm];
    assert.equal(agg.requests, frames.length);
    assert.equal(agg.ms, sum(group.map(r => r.ms)));
    assert.equal(agg.nonCached, sum(frames.map(f => f.usage[0]-f.usage[2]+f.usage[1])));
    assert.equal(agg.usdE7, sum(frames.map(f => 20*f.usage[0]+100*f.usage[1]-18*f.usage[2])));
    assert.equal(agg.cacheRead, 5120);
    assert.ok(frames.every(f => f.usage[3] === null && f.usage[0]+f.usage[1] === f.usage[4]));
  }
});

test('the alias does not meet the preregistered criteria even with cheaper aggregate usage', () => {
  const nonCached = r => sum(r.frames.map(f => f.usage[4]-f.usage[2]));
  const deltas = cases.map((_, p) => sum(rows.filter(r => r.cell[0] !== p)
    .map(r => (r.cell[2] === 'S' ? -1 : 1)*nonCached(r))));
  assert.deepEqual(deltas, packet.result.omitOneNonCachedDelta);
  assert.equal(deltas[4], 16);
  assert.equal(packet.result.quality || packet.result.economy, false);
  assert.equal(packet.result.decision, 'KEEP_SOURCE_SELECTION');
});
