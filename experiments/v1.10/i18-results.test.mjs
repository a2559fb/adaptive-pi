import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { digest } from './i16-project.mjs';
import { apply } from './i18-work.mjs';

const read = f => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const { cases } = read('./i18-cases.json');
const { comparison: c, rows, hashes, ...meta } = read('../data/v1.10/i18-live.json');
const pairs = cases.map((_,p) => ['N','R'].map(a => rows.find(r => equal(r.cell, [p,a]))));
const sum = arr => arr.reduce((x,y) => x+y, 0);
const keys = { F: 'files', H: 'history', O: 'outputs' };

// Represent just the variable part of the next input. Calls and results are rebuilt
// in order; the agent's free text, usage and original call IDs are not replayed.
function returned(p, arm, code) {
  const f = cases[p];
  if (code === 'V') return `${f.id} v${f.version}: ${JSON.stringify(f.example)} -> ${JSON.stringify(f.observed)}`;
  const value = {};
  for (const ch of f.order) if (code.includes(ch)) {
    const key = keys[ch];
    value[key] = key === 'files' ? f.files : key === f.source ? (arm === 'R' ? f.record : f.neutral) : f.other;
  }
  return JSON.stringify(value);
}

function replay({ cell: [p,arm], frames }) {
  return frames.slice(0,-1).map(({ batch }) => batch.map(code => [code, returned(p,arm,code)]));
}

function tally(part) {
  const frames = part.flatMap(r => r.frames);
  const count = fn => sum(frames.map(f => fn(...f.usage)));
  const calls = part.flatMap(r => replay(r).flat());
  const reads = calls.filter(([code]) => code !== 'V');
  const jobs = calls.filter(([code]) => code === 'V');
  const passed = part.filter(({ cell: [p], outcome, choice }) => outcome === 'written' &&
    equal(cases[p].inputs.map(x => apply(p, choice, x)), cases[p].test)).length;
  return { passed, rework: part.length-passed, requests: frames.length, ms: sum(part.map(r => r.ms)),
    bodyBytes: sum(frames.map(f => f.bytes)), input: count(i => i), output: count((i,o) => o),
    total: count((i,o) => i+o), cacheRead: count((i,o,k) => k), nonCached: count((i,o,k) => i+o-k),
    usdE7: count((i,o,k) => 20*(i-k)+100*o+2*k), reasoning: count((...v) => v[5]),
    reads: reads.length, objects: sum(reads.map(([code]) => new Set(code).size)),
    readBytes: sum(reads.map(([,s]) => Buffer.byteLength(s))), previews: jobs.length,
    previewBytes: sum(jobs.map(([,s]) => Buffer.byteLength(s))),
    requestedReads: frames.flatMap(f => f.batch).filter(x => x !== 'V').length,
    requestedPreviews: frames.flatMap(f => f.batch).filter(x => x === 'V').length };
}

test('I18: eight independent pairs in the registered order, no shared prefixes or duplicated scoring', () => {
  for (const [name, hash] of Object.entries(hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+name, import.meta.url))), hash, name);
  }
  assert.equal(meta.projects, 8);
  assert.equal(meta.production_change || meta.provider_bill_verified, false);
  assert.equal(meta.astra_requests+meta.natural_tasks, 0);
  assert.deepEqual(rows.map(r => r.cell), cases.flatMap((f,p) => [...f.arms].map(a => [p,a])));
  for (const [n,r] of pairs) {
    assert.equal(n.frames[0].bytes, r.frames[0].bytes);
    assert.equal(n.frames[0].usage[0], r.frames[0].usage[0]);
    assert.deepEqual(n.choice, r.choice);
  }
  assert.ok(rows.every(r => r.fileBytes > 0 && r.fileBytes <= 512 && r.frames.at(-1).batch.length === 0));
  assert.equal(tally(rows).passed, 16);
});

test('only a previous completed query can supply evidence to a decision to compute', () => {
  const routes = rows.map(row => {
    const [p] = row.cell;
    const batches = replay(row).map(group => group.map(([code]) => code));
    const v = batches.findIndex(group => group.includes('V'));
    const seen = batches.findIndex(group => group.some(code => [...code].some(k => keys[k] === cases[p].source)));
    if (seen < 0) return v < 0 ? 'neither' : 'previewOnly';
    return v < 0 ? 'readOnly' : v === seen ? 'sameBatch' : v > seen ? 'readFirst' : 'previewFirst';
  });
  assert.deepEqual(routes, c.routes);
  assert.deepEqual(rows.filter((r,i) => routes[i] === 'readFirst').map(r => r.cell), [[3,'N']]);
  assert.deepEqual(rows.filter((r,i) => r.cell[1] === 'R' && routes[i] === 'sameBatch').map(r => r.cell[0]), [0,7]);
  assert.deepEqual(pairs.slice(0,6).map(([,r]) => c.routes[rows.indexOf(r)]), ['sameBatch', ...Array(5).fill('previewOnly')]);
  const fewer = [], more = [];
  for (const [p,pair] of pairs.entries()) {
    const [n,r] = pair.map(row => tally([row]));
    if (r.passed && n.passed && r.previews !== n.previews) (r.previews < n.previews ? fewer : more).push(p);
  }
  assert.deepEqual([fewer, more], [c.fewerPreviews, c.morePreviews]);
  assert.deepEqual([fewer, more], [[], [7]]);
});

test('two pairs have matching requests throughout yet opposite usage differences', () => {
  const matching = pairs.filter(([n,r]) => equal(replay(n), replay(r)));
  assert.deepEqual(matching.map(([n]) => n.cell[0]), [5,6]);
  assert.deepEqual(matching.map(([n,r]) => tally([r]).nonCached-tally([n]).nonCached), [509,-327]);
  assert.deepEqual(pairs.filter(([n,r]) => !equal(n.frames[0].batch, r.frames[0].batch)).map(([n]) => n.cell[0]), [1,2,3,4,7]);
  const stage = (arm,step) => sum(rows.filter(r => r.cell[1] === arm && step < r.frames.length).map(r => {
    const [i,o,k] = r.frames[step].usage;
    return i+o-k;
  }));
  assert.deepEqual([0,1,2].map(j => stage('R',j)-stage('N',j)), [-132,-364,959]);
});

test('equal raw record lengths do not guarantee equal encoded continuations', () => {
  const sizes = cases.map((f,p) => {
    assert.equal(Buffer.byteLength(f.neutral), Buffer.byteLength(f.record));
    const [n,r] = ['N','R'].map(arm => returned(p,arm,'FHO'));
    return [r.length-n.length, JSON.stringify(r).length-JSON.stringify(n).length];
  });
  assert.deepEqual(sizes, c.allSourceByteDelta);
  assert.deepEqual(sizes.filter(([a]) => a), Array(3).fill([4,12]));
  const [n,r] = pairs[0].map(row => row.frames[1]);
  assert.deepEqual([r.bytes-n.bytes, r.usage[0]-n.usage[0]], [12,12]);
});

test('physical transmissions, reference executions, source reads and token counts reconcile separately', () => {
  const all = tally(rows);
  assert.deepEqual([all.requests, all.previews, all.reads, all.objects], [37,15,16,28]);
  assert.deepEqual([all.nonCached, all.total, all.usdE7, meta.elapsedMs-all.ms], [12139,21611,543324,1]);
  assert.ok(rows.flatMap(r => r.frames).every(({ usage: [i,o,k,w,t,r] }) =>
    w === null && k <= i && i+o === t && r <= o && r !== null));
  for (const a of 'NR') {
    const part = rows.filter(r => r.cell[1] === a);
    assert.deepEqual(tally(part), c.arms[a]);
    for (const [name, testGroup] of Object.entries({ currentExamples: p => p < 6, controls: p => p >= 6,
      history: p => p < 6 && cases[p].source === 'history', outputs: p => p < 6 && cases[p].source === 'outputs',
      neutralFirst: p => cases[p].arms === 'NR', recordFirst: p => cases[p].arms === 'RN' })) {
      assert.deepEqual(tally(part.filter(r => testGroup(r.cell[0]))), c.groups[name][a]);
    }
  }
});

test('no quality gain and no robust savings, including the two controls', () => {
  for (const [p,omitted] of c.omit.entries()) {
    const [n,r] = ['N','R'].map(a => tally(rows.filter(row => row.cell[0] !== p && row.cell[1] === a)));
    for (const key of ['passed','nonCached','ms','usdE7']) assert.deepEqual(omitted[key], [n[key],r[key]]);
    assert.equal(r.nonCached < n.nonCached, p === 5);
  }
  const { N, R } = c.arms;
  assert.deepEqual([N.passed, R.passed, N.rework, R.rework], [8,8,0,0]);
  assert.ok(R.nonCached*100 > N.nonCached*105 && R.ms*10 <= N.ms*11);
  assert.deepEqual([c.wins,c.losses,c.quality,c.economy,c.timeWithinLimit], [[],[],false,false,true]);
  assert.equal(c.decision, 'KEEP_INDEPENDENT_VERIFICATION');
});
