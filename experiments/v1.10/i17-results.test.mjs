import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { test } from 'node:test';
import { digest } from './i16-project.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const { cases } = read('./i17-cases.json');
const { comparison: results, rows, hashes, physical, ...meta } = read('../data/v1.10/i17-live.json');
const sum = values => values.reduce((a, b) => a+b, 0);
const segments = rows.flatMap(row => Object.values(row));
const seq = n => Array.from({ length: n }, (_, i) => i);

// Independently execute the artifacts encoded as option indices, not the Python scores.
function run(p, { outcome, choice }) {
  if (outcome !== 'written') return null;
  const [a, b] = Object.values(cases[p].options).map((values, i) => values[choice[i]]);
  switch (p) {
    case 0: return [0, 9, 100].map(i => 'P'+String(i+Number(b)).padStart(Number(a), '0'));
    case 1: {
      const entries = [[7,30],[1,55],[3,8],[9,30],[6,8]];
      return entries.sort(([id,score], [j,n]) => (a === 'low' ? score-n : n-score) ||
        (b === 'early' ? id-j : j-id)).map(([id]) => id);
    }
    case 2: {
      const hall = seq(3).map(() => Array(4));
      const cols = b === 'right' ? [3,2,1,0] : [0,1,2,3];
      let n = 0;
      if (a === 'column') for (const j of cols) for (const r of hall) r[j] = ++n;
      else for (const r of hall) for (const j of cols) r[j] = ++n;
      return hall.flat();
    }
    case 3: return seq(21).filter(t => t >= Number(a) && (t-Number(a)) % Number(b) === 0);
    case 4: return ['05','81'].map(id => [a,id].join(b === 'dash' ? '-' : '.'));
    case 5: return [1,8,9,23].map(n => Math.ceil(n/Number(a))+Number(b));
    default: throw Error('unknown fixture');
  }
}

function tally(parts) {
  const frames = parts.flatMap(s => s.frames);
  const counter = f => sum(frames.map(({ usage }) => f(...usage)));
  return { requests: frames.length, ms: sum(parts.map(s => s.ms)), bodyBytes: sum(frames.map(f => f.bytes)),
    readCalls: sum(frames.map(f => f.calls.length)), input: counter(i => i), output: counter((_,o) => o),
    total: counter((i,o) => i+o), cacheRead: counter((i,o,c) => c), nonCached: counter((i,o,c) => i+o-c),
    reasoning: counter((...v) => v[5]), usdE7: counter((i,o,c) => 20*i+100*o-18*c) };
}

function paths(group, labels) {
  return tally(group.flatMap(row => [...labels].flatMap(a => [row.P, row[a]])));
}

test('I17 binds one closed sample with six projects, not 24 independent tasks', () => {
  for (const [path, hash] of Object.entries(hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+path, import.meta.url))), hash);
  }
  assert.equal(rows.length, 6);
  assert.equal(meta.natural_tasks, 0);
  assert.equal(meta.provider_bill_verified, false);
  assert.equal(meta.astra_requests, 0);
  assert.equal(meta.production_change, false);
  assert.equal(segments.filter(s => s.outcome === 'written').length, 16);
  assert.deepEqual(segments.filter(s => s.outcome === 'fields'), [rows[2].Y, rows[2].N]);
});

test('split at the first request for the one variable source, equal first continuation sizes', () => {
  for (const [p, row] of rows.entries()) {
    const code = cases[p].source === 'history' ? 'H' : 'O';
    assert.equal(Object.keys(row).join(''), 'P'+cases[p].branches);
    assert.equal(row.P.outcome, 'split');
    for (const [i, f] of row.P.frames.entries()) {
      assert.equal(f.calls.join('').includes(code), i === row.P.frames.length-1);
    }
    assert.equal(new Set([row.N, row.X, row.Y].map(s => s.frames[0].bytes)).size, 1);
  }
  assert.deepEqual(rows.map(r => r.P.frames.length), [1,2,1,1,1,1]);
});

test('hidden inputs check own-world success and opposite-world failure separately', () => {
  const gains = [], losses = [], dual = [];
  let neutral = 0, informative = 0;
  for (const [p, row] of rows.entries()) {
    const pass = a => cases[p].test.map(t => same(run(p, row[a]), t));
    const N = pass('N'), X = pass('X'), Y = pass('Y');
    assert.deepEqual(results.checks[p], { N, X, Y });
    if (X[0] && Y[1] && !X[1] && !Y[0]) dual.push(p);
    for (const [i, valid] of [X[0], Y[1]].entries()) {
      neutral += Number(N[i]);
      informative += Number(valid);
      if (N[i] !== valid) (valid ? gains : losses).push([p, 'XY'[i]]);
    }
  }
  assert.deepEqual([neutral, informative], [4, 10]);
  assert.deepEqual([results.NN.passed, results.XY.passed], [neutral, informative]);
  assert.deepEqual([gains, losses, dual], [results.wins, results.losses, results.dual]);
  assert.deepEqual(dual, [0,1,3]);
  assert.deepEqual(losses, []);
  assert.deepEqual(run(2, rows[2].X).slice(0,4), [4,3,2,1]); // wrong layout, not missing
});

test('real attempts are counted once; neither comparison column is the physical bill', () => {
  const all = tally(segments);
  all.ms += physical.betweenMs;
  for (const [k, v] of Object.entries(all)) assert.equal(physical[k], v, k);
  assert.equal(physical.requests, 26);
  assert.equal(physical.nonCached, 9481);
  for (const arm of ['NN','XY']) {
    const sums = paths(rows, arm);
    for (const [k, v] of Object.entries(sums)) assert.equal(results[arm][k], v, arm+' '+k);
  }
  const prefixes = tally(rows.map(r => r.P));
  const naive = paths(rows, 'NXY');
  assert.equal(naive.requests, 40);
  for (const k of ['requests','total','nonCached','usdE7']) assert.equal(naive[k]-physical[k], 2*prefixes[k]);
  assert.ok(segments.flatMap(s => s.frames).every(({ usage: [i,o,c,w,t,r] }) =>
    w === null && i+o === t && c <= i && r <= o && t > 0));
});

test('backend remounts, read calls, and returned objects are distinct', () => {
  const names = { F: 'files', H: 'history', O: 'outputs' };
  let objects = 0, bytes = 0, replay = 0, replayBytes = 0;
  for (const [p, row] of rows.entries()) {
    const f = cases[p];
    for (const arm of Object.keys(row)) {
      const frames = row[arm].frames;
      const prior = arm === 'P' ? [] : row.P.frames;
      const shown = [...prior, ...frames.slice(0,-1)];
      for (const [j, frame] of shown.entries()) for (const call of frame.calls) {
        const obj = {};
        for (const k of new Set(call)) {
          const key = names[k];
          obj[key] = key === 'files' ? f.files : key === f.source ? f.versions['NXY'.indexOf(arm)] : f.other;
        }
        const size = Buffer.byteLength(JSON.stringify(obj));
        objects += Object.keys(obj).length;
        bytes += size;
        if (j < prior.length-1) {
          replay += Object.keys(obj).length;
          replayBytes += size;
        }
      }
    }
  }
  assert.deepEqual([objects, bytes, replay, replayBytes], [54, 6849, 6, 990]);
  assert.deepEqual([objects, bytes, replay, replayBytes],
    [physical.objects, physical.returnedBytes, physical.remounted, physical.remountedBytes]);
});

test('project exclusions preserve the direction but not necessarily the 10% margin', () => {
  for (const [p, omitted] of results.omit.entries()) {
    const rest = rows.filter((_, j) => j !== p);
    const left = paths(rest, 'NN'), right = paths(rest, 'XY');
    for (const k of ['ms','nonCached','usdE7']) assert.deepEqual(omitted[k], [left[k], right[k]]);
    assert.ok(right.nonCached < left.nonCached);
  }
  assert.deepEqual(results.omit[0].nonCached, [8842,8425]);
  assert.ok(results.quality && results.economy && results.timeWithinLimit);
  assert.equal(results.decision, 'REPLICATE_ON_NEW_PROJECTS');
});
