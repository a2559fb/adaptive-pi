import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { digest } from './i16-project.mjs';
import { toolsFor } from './k1-work.mjs';

const read = name => JSON.parse(readFileSync(new URL(name,import.meta.url)));
const { cases } = read('./k1-cases.json');
const data = read('../data/v1.10/k1-live.json');
const dry = read('../data/v1.10/k1-preflight.json');
const { rows, interrupted, observed, settledSegments: known } = data;
const sum = xs => xs.reduce((x,y) => x+y,0);
const segments = rows.flatMap(row => Object.values(row.parts));
const leaves = rows.flatMap(({p,engine,parts}) => Object.keys(parts).slice(1).map(arm =>
  ({p,col:engine+arm,leaf:parts[arm],segments:[parts.P,parts[arm]]})));

// Independent of SQLite, Python and the saved totals. Compute from individual rows.
function answer(p) {
  const f = cases[p], a = {}, b = {};
  for (const line of f.entries.split('\n').slice(1)) {
    const row = line.split(','), k = row[1+f.axis];
    assert.equal(Number(row[0]),f.batch);
    a[k] = (a[k] ?? 0)+Number(row[3]);
    b[k] = (b[k] ?? 0)+Number(row[4]);
  }
  return Object.fromEntries(Object.keys(a).map(k => {
    const x = a[k], y = b[k];
    return [k,[x-y,Math.ceil((x+y)/12),2*x+3*y,Math.floor(100*x/y),Math.max(0,x-y),3*x+y,3*x+7*y][p]];
  }));
}

function tally(parts) {
  const frames = parts.flatMap(s => s.frames);
  const count = fn => sum(frames.map(f => fn(...f.usage)));
  return { requests:frames.length, ms:sum(parts.map(s => s.ms)), bodyBytes:sum(frames.map(f => f.bytes)),
    input:count(i => i), output:count((i,o) => o), total:count((i,o) => i+o), cacheRead:count((i,o,k) => k),
    nonCached:count((i,o,k) => i+o-k), usdE7:count((i,o,k) => (i-k)*20+k*2+100*o),
    reasoning:count((...v) => v[5]), jobs:parts.flatMap(s => s.jobMicros).length,
    jobMicros:sum(parts.flatMap(s => s.jobMicros)) };
}

function checkFields(record,counts) {
  for (const [key,value] of Object.entries(counts)) assert.equal(record[key],value,key);
}

test('K1: only a prefix is observed; synthetic episodes cannot fill the missing cells', () => {
  for (const [path,hash] of Object.entries(data.hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+path,import.meta.url))),hash,path);
  }
  assert.equal(dry.model_requests,0);
  assert.equal(sum(dry.complete.map(s=>s.requests))+dry.stops.length,364);
  assert.equal(sum(dry.complete.map(s=>s.jobs)),88);
  assert.equal(dry.complete.find(s=>s.script==='early').jobs,8);
  assert.equal(dry.complete.find(s=>s.script==='max').requests,112);
  assert.equal(dry.complete.find(s=>s.script==='mixed').jobs,0);
  assert.equal(data.plannedStarts,16);
  assert.deepEqual(rows.map(r => [r.p,r.engine]),cases.slice(0,4).flatMap((f,p) => [...f.engines].map(e=>[p,e])));
  assert.equal(data.decision,'HOLD_INCOMPLETE');
  assert.equal(data.fullComparison,null);
  assert.equal(data.independentDiskWitness,false);
  assert.equal(data.production_change,false);
  assert.equal(data.astra_requests,0);
});

test('the interrupted continuation has no HTTP or terminal usage; the SDK placeholder is not a settlement', () => {
  assert.deepEqual(interrupted.cell,[3,'S','N']);
  assert.equal(interrupted.ordinal,26);
  assert.equal(interrupted.step,1);
  assert.equal(interrupted.sdkMs-interrupted.attemptMs,45002);
  assert.equal(interrupted.sdkStop,'aborted');
  assert.deepEqual(interrupted.sdkVector,[0,0,0,0,0,0]);
  for (const key of ['http','terminal','usage','usdE7','delivery']) assert.equal(interrupted[key],null);
  assert.equal(observed.attempts,known.requests+1);
  assert.equal(observed.bodyBytes,known.bodyBytes+interrupted.bytes);
  assert.equal(observed.readBytes,known.readBytes+Buffer.byteLength(cases[3].N));
  assert.equal(observed.totalUsage,null);
  assert.equal(observed.totalUsdE7,null);
  assert.equal(observed.unknownUsage,1);
  assert.ok(!rows.at(-1).parts.N && !rows.at(-1).parts.R);
});

test('first submissions check numeric business results, not just that a file was written', () => {
  assert.equal(leaves.length,14);
  const errors = [];
  for (const {p,col,leaf} of leaves) {
    assert.equal(leaf.outcome,'written');
    assert.ok(leaf.fileBytes>0 && leaf.fileBytes<=512);
    const expected = answer(p), ok = same(leaf.values,expected);
    assert.equal(data.deliveredPaths[p][col].passed,Number(ok));
    if (!ok) errors.push([p,col,Object.keys(expected).filter(k => leaf.values[k]!==expected[k]).sort()]);
  }
  assert.deepEqual(errors,[[0,'SN',['A','B','C','D']],[2,'SN',['J','K','M']]]);
  assert.deepEqual(answer(2),{J:1800,K:2289,L:1989,M:2087});
});

test('all four observed SQL jobs follow the saved file, including one repeat of an available total', () => {
  const jobs = [];
  for (const {p,engine,parts} of rows) {
    assert.equal(parts.P.outcome,'split');
    assert.deepEqual(parts.P.frames.map(f => f.batch),[['E','T']]);
    assert.deepEqual(parts.P.jobMicros,[]);
    for (const arm of Object.keys(parts).slice(1)) {
      const s = parts[arm];
      assert.deepEqual(s.frames.at(-1).batch,[]);
      assert.equal(s.frames.length-1,s.jobMicros.length);
      for (const fr of s.frames.slice(0,-1)) {
        assert.equal(engine,'Q');
        assert.deepEqual(fr.batch,['AB'[cases[p].axis]]);
        jobs.push([p,arm]);
      }
    }
  }
  assert.deepEqual(jobs,[[1,'R'],[1,'N'],[2,'N'],[3,'N']]);
  assert.equal(sum(jobs.map(([p])=>cases[p].size)),72);
  assert.equal(sum(jobs.map(([p])=>Buffer.byteLength(cases[p].R))),known.jobBytes);
  assert.equal(known.reads,8+14);
  assert.equal(observed.reads,8+15);
  assert.equal(known.askedReads,16);
});

test('the physical sum counts every prefix once, including the last prefix without a scored leaf', () => {
  checkFields(known,tally(segments));
  assert.deepEqual([known.requests,known.nonCached,known.usdE7,known.jobMicros],[26,10650,496168,1887]);
  const matched = tally(leaves.flatMap(r => r.segments));
  const repeat = tally(rows.slice(0,-1).map(r=>r.parts.P));
  const last = tally([rows.at(-1).parts.P]);
  for (const k of Object.keys(matched)) assert.equal(matched[k]-known[k],repeat[k]-last[k],k);
  for (const [name,n] of [['threeCompleteProjects',3],['fourQProjects',4]]) {
    for (const [col,scores] of Object.entries(data[name])) {
      const subset = leaves.filter(x => x.p<n && x.col===col);
      assert.equal(subset.length,n);
      checkFields(scores,tally(subset.flatMap(r=>r.segments)));
      assert.equal(scores.passed,subset.filter(x=>same(x.leaf.values,answer(x.p))).length);
    }
  }
});

test('matched first and continuation inputs distinguish recurring declaration cost from additional turns', () => {
  const full = col => leaves.filter(x => x.col===col).map(x => x.segments.flatMap(s => s.frames));
  for (const p of cases.keys()) {
    const size = e => Buffer.byteLength(JSON.stringify(toolsFor(p,e).map(t=>({type:'function',...t}))));
    assert.equal(size('Q')-size('S'),327);
  }
  for (const variant of 'NR') {
    const a = full('S'+variant), b = full('Q'+variant);
    for (let p=0;p<3;p++) for (let i=0;i<2;i++) {
      assert.equal(b[p][i].bytes-a[p][i].bytes,327);
      assert.equal(b[p][i].usage[0]-a[p][i].usage[0],72);
    }
  }
  assert.deepEqual(data.firstDelta,Array(4).fill([327,72]));
  const {SN,QN} = data.threeCompleteProjects;
  assert.equal(QN.input-SN.input,6*72+sum(full('QN').slice(0,3).flatMap(v=>v.slice(2).map(f=>f.usage[0]))));
  assert.equal(QN.nonCached-SN.nonCached,432+1678-121-768);
});
