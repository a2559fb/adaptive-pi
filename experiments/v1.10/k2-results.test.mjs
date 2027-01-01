import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { digest } from './i16-project.mjs';

const load = f => JSON.parse(readFileSync(new URL(f,import.meta.url)));
const { cases } = load('./k2-cases.json');
const dry = load('../data/v1.10/k2-preflight.json');
const { rows, comparison:c, elapsedMs, hashes, ...meta } = load('../data/v1.10/k2-live.json');
const pairs = cases.map((_,p)=>['B','M'].map(a=>rows.find(r=>r.p===p && r.arm===a)));
const sum = xs => xs.reduce((x,y)=>x+y,0);

// Independent of the tool's SQL and of the Python scoring code.
function answer(p) {
  if (p===7) return { J:25,K:15,L:40,M:30 };
  const f = cases[p];
  const groups = Object.groupBy(f.entries.split('\n').slice(1).map(line=>line.split(',')),r=>r[f.axis]);
  const values = {};
  for (const [k,part] of Object.entries(groups)) {
    const score = (a,b)=>sum(part.map(r=>a*Number(r[2])+b*Number(r[3])));
    values[k] = [score(4,10),score(1,-1),Math.ceil(score(1,1)/25),score(8,3),score(1,1),
      Math.trunc(score(100,0)/score(1,1)),Math.max(...part.map(r=>Number(r[2])))][p];
  }
  return values;
}

function tally(group) {
  const frames = group.flatMap(r=>r.frames);
  const count = fn => sum(frames.map(f=>fn(...f.usage)));
  const counts = { ms:sum(group.map(r=>r.ms)),requests:frames.length,bodyBytes:sum(frames.map(f=>f.bytes)),
    input:count(i=>i),output:count((i,o)=>o),total:count((i,o)=>i+o),cacheRead:count((i,o,k)=>k),
    nonCached:count((i,o,k)=>i-k+o),usdE7:count((i,o,k)=>(i-k)*20+2*k+100*o),reasoning:count((...v)=>v[5]),
    passed:0,noRawPassed:0,stats:0,rawReads:0,rawBytes:0,rawWireBytes:0,afterRaw:0,withRaw:0,beforeRaw:0,
    jobs:0,inputRows:0,jobMicros:sum(group.flatMap(r=>r.jobMicros)) };
  for (const { p,frames,values,outcome,jobMicros } of group) {
    const raw = cases[p].entries;
    let seen = false, jobs = 0;
    for (const [i,fr] of frames.slice(0,-1).entries()) {
      const how = seen?'afterRaw':fr.batch.includes('E')?'withRaw':'beforeRaw';
      for (const action of fr.batch) {
        if (action==='E') {
          seen = true;
          counts.rawReads++;
          counts.rawBytes += Buffer.byteLength(raw);
          counts.rawWireBytes += (Buffer.byteLength(JSON.stringify(raw))-2)*(frames.length-i-1);
        } else if (action==='I') counts.stats++;
        else {
          assert.equal(action,'AB'[cases[p].axis]);
          jobs++; counts[how]++;
          counts.inputRows += raw.split('\n').length-1;
        }
      }
    }
    assert.equal(jobs,jobMicros.length);
    counts.jobs += jobs;
    const passed = outcome==='written' && equal(answer(p),values);
    counts.passed += Number(passed);
    counts.noRawPassed += Number(passed && !seen);
  }
  return counts;
}

function verify(expected,group) {
  for (const [k,v] of Object.entries(tally(group))) assert.equal(expected[k],v,k);
}

test('K2 binds 16 new cells, not simulated deliveries; nonzero workers left independent witnesses', () => {
  for (const [file,hash] of Object.entries(hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+file,import.meta.url))),hash,file);
  }
  assert.deepEqual(rows.map(r=>[r.p,r.arm]),dry.cells);
  assert.equal(sum(dry.complete.map(r=>r.requests))+dry.stops.length+8,435);
  assert.equal(dry.interrupted.length,2);
  for (const t of dry.interrupted) assert.deepEqual([t.status,t.directories,t.closed,t.verifiedFiles],[17,2,1,1]);
  assert.ok(rows.every(r=>r.outcome==='written' && r.fileBytes>0 && !r.frames.at(-1).batch.length));
  assert.equal(meta.astra_requests+meta.natural_tasks,0);
  assert.equal(meta.production_change || meta.provider_bill_verified,false);
});

test('equal-action paths pay the metadata byte increment on every frame; direct computation can avoid raw data', () => {
  const wire = dry.wireBytes;
  const savings = [232,233,671,671,1370,1366];
  for (const [p,[b,m]] of pairs.entries()) {
    const n = Buffer.byteLength(' '+cases[p].meta);
    assert.deepEqual(c.firstDelta[p],[n,m.frames[0].usage[0]-b.frames[0].usage[0]]);
    assert.equal(m.frames[0].bytes-b.frames[0].bytes,n);
    const j = rows.indexOf(b), k = rows.indexOf(m);
    for (const [name,length] of Object.entries({idle:1,raw:2,compute:2,catalog:3,together:2,sequential:3,repeat:4,last:4})) {
      assert.equal(wire[name][k]-wire[name][j],n*length);
    }
    if (p<6) assert.equal(wire.raw[j]-wire.compute[j],savings[p]);
  }
  assert.equal(sum(rows.filter(r=>r.arm==='M').map(r=>r.frames.length*(cases[r.p].meta.length+1))),1214);
});

test('first delivery and data transfer are separate outcomes', () => {
  assert.deepEqual(rows.filter(r=>!equal(answer(r.p),r.values)).map(r=>[r.p,r.arm]),[[1,'B']]);
  assert.deepEqual(answer(1),{J:120,K:307,L:179,M:55});
  assert.equal(pairs[1][0].values.J,129);
  const less=[],more=[];
  for (const [p,pair] of pairs.entries()) {
    const [b,m]=pair.map(r=>tally([r]));
    if (b.passed && m.passed && m.rawWireBytes!==b.rawWireBytes) (m.rawWireBytes<b.rawWireBytes?less:more).push(p);
  }
  assert.deepEqual([less,more],[[0,3,4,5],[2]]);
  assert.deepEqual([c.lessRaw,c.moreRaw],[less,more]);
  assert.deepEqual([c.wins,c.losses],[[1],[]]);
});

test('raw results, repeated wire contents, job inputs and actual model usage agree per group', () => {
  for (const a of 'BM') {
    const part=rows.filter(r=>r.arm===a);
    verify(c.columns[a],part);
    for (const [k,group] of Object.entries({additive:[0,1,2,3,4,5],rows24:[0,1],rows64:[2,3],rows128:[4,5],
      detail:[6],idle:[7],Bfirst:[0,2,4,6],Mfirst:[1,3,5,7]})) verify(c.groups[k][a],part.filter(r=>group.includes(r.p)));
  }
  const all=tally(rows);
  assert.deepEqual([all.requests,all.total,all.nonCached,all.usdE7,elapsedMs-all.ms],[38,30946,19938,717016,1]);
  assert.deepEqual([all.rawBytes,all.rawWireBytes,all.jobs,all.inputRows],[6462,11695,11,840]);
  assert.ok(rows.flatMap(r=>r.frames).every(({usage:[i,o,k,w,t,r]})=>i+o===t && k<=i && w===null && r!==null && r<=o));
  assert.equal(sum(pairs.map(([b])=>b.frames[0].usage[2])),1792);
  assert.equal(sum(pairs.map(([,m])=>m.frames[0].usage[2])),0);
});

test('the economy test survives any single omission, but removing both 128-row projects reverses direction', () => {
  for (const [p,rest] of c.omit.entries()) {
    const [b,m]=['B','M'].map(a=>tally(rows.filter(r=>r.arm===a && r.p!==p)));
    for (const key of Object.keys(rest)) assert.deepEqual(rest[key],[b[key],m[key]]);
    assert.ok(m.nonCached<b.nonCached);
  }
  assert.deepEqual(['B','M'].map(a=>tally(rows.filter(r=>r.arm===a && ![4,5].includes(r.p))).nonCached),[6764,7352]);
  const {B,M}=c.columns;
  assert.ok(M.passed>=B.passed && 10*M.nonCached<=9*B.nonCached && 10*M.ms<=11*B.ms);
  assert.ok(c.economy && !c.quality && c.timeWithinLimit);
  assert.equal(c.decision,'REPLICATE_ON_NEW_PROJECTS');
});
