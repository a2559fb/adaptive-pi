import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { digest } from './i16-project.mjs';

const load = f => JSON.parse(readFileSync(new URL(f,import.meta.url)));
const { cases } = load('./k3-cases.json');
const dry = load('../data/v1.10/k3-preflight.json');
const { rows, comparison:c, elapsedMs, hashes, ...meta } = load('../data/v1.10/k3-live.json');
const pairs = cases.map((_,p)=>['M','D'].map(a=>rows.find(r=>r.p===p && r.arm===a)));
const sum = xs => xs.reduce((x,y)=>x+y,0);
const wire = s => Buffer.byteLength(JSON.stringify(s))-2;
const data = f => {
  const [labels,...rows] = f.csv.split('\n').map(s=>s.split(','));
  return rows.map(r=>Object.fromEntries(labels.map((k,j)=>[k,j<2?r[j]:Number(r[j])])));
};

// Select by name or business columns, not by the fixture's index list or the SQL results.
function answer(p) {
  const project = cases[p];
  if (project.id==='Fern') return {J:31,K:24,L:52,M:18};
  const key = project.header.split(',')[0];
  const parts = Object.groupBy(project.files.flatMap(data),r=>r[key]);
  function value(group) {
    const total = k => sum(group.map(r=>r[k]??0));
    switch (project.id) {
      case 'Opal': return 6*total('cartons')+9*total('cases');
      case 'Tern': return Math.ceil((total('vans')+total('cars'))/20);
      case 'Ember': return 7*total('standard')+3*total('concession');
      case 'Violet': return 12*total('dozens')+total('loose');
      case 'Nimbus': return total('regular')+total('express');
      case 'Spruce': return total('firs')+total('pines')-total('disease')-total('storm');
      case 'Shoal': return Math.max(...group.filter(r=>'kg' in r).map(r=>r.kg));
      default: assert.fail('unregistered project');
    }
  }
  return Object.fromEntries(Object.entries(parts).map(([k,v])=>[k,value(v)]));
}

function aggregate(group) {
  const frames = group.flatMap(r=>r.frames);
  const count = fn => sum(frames.map(f=>fn(...f.usage)));
  const t = {ms:sum(group.map(r=>r.ms)),requests:frames.length,bodyBytes:sum(frames.map(f=>f.bytes)),
    input:count(i=>i),output:count((i,o)=>o),total:count((i,o)=>i+o),cacheRead:count((i,o,k)=>k),
    nonCached:count((i,o,k)=>i-k+o),usdE7:count((i,o,k)=>(i-k)*20+2*k+100*o),reasoning:count((...v)=>v[5]),
    passed:0,noRawPassed:0,rawReads:0,rawBytes:0,rawRows:0,rawWireBytes:0,rawWireRows:0,otherWireBytes:0,
    lists:0,listBytes:0,listWireBytes:0,attachedBytes:0,baseBytes:0,afterRaw:0,beforeRaw:0,afterList:0,beforeList:0,
    jobs:0,inputRows:0,jobBytes:0,jobWireBytes:0,jobMicros:sum(group.flatMap(r=>r.jobMicros))};
  for (const row of group) {
    const {p,arm,frames,jobMicros} = row;
    const project = cases[p], first = pairs[p][1].frames[0];
    const catalog = project.files.map(({csv,name})=>{
      const [head,...body] = csv.split('\n');
      return `${name}: ${body.length} data rows, ${Buffer.byteLength(csv)} bytes; header: ${head}.`;
    }).join('\n');
    const extra = arm==='M'?wire(' '+catalog):0;
    t.baseBytes += first.bytes*frames.length;
    t.attachedBytes += extra*frames.length;
    assert.equal(frames[0].bytes,first.bytes+extra);
    const read = new Set();
    let listed=false, jobs=0;
    for (const [j,{batch}] of frames.slice(0,-1).entries()) {
      const copies = frames.length-1-j;
      for (const action of batch) {
        if (action==='L') {
          t.lists++;
          t.listBytes += Buffer.byteLength(catalog);
          t.listWireBytes += copies*wire(catalog);
          continue;
        }
        const [op,i] = action;
        const file = project.files[Number(i)];
        if (op==='E') {
          t.rawReads++;
          t.rawRows += data(file).length;
          t.rawBytes += Buffer.byteLength(file.csv);
          t.rawWireBytes += wire(file.csv)*copies;
          t.rawWireRows += data(file).length*copies;
          if (!project.wanted.includes(Number(i))) t.otherWireBytes += wire(file.csv)*copies;
          continue;
        }
        assert.ok(['A','B'].includes(op));
        assert.ok(!batch.includes('L') && !batch.includes('E'+i));
        assert.ok(project.wanted.includes(Number(i)));
        const [axis,x,y] = [project.header.split(',')[0],...file.csv.split('\n')[0].split(',').slice(2)];
        assert.equal(file.csv.split(',')['AB'.indexOf(op)],axis);
        const groups = Object.groupBy(data(file),r=>r[axis]);
        const result = [[axis,x,y],...Object.keys(groups).sort().map(k=>[k,...[x,y].map(v=>sum(groups[k].map(r=>r[v])))])]
          .map(a=>a.join(',')).join('\n');
        t.jobBytes += Buffer.byteLength(result);
        t.jobWireBytes += wire(result)*copies;
        jobs++; t.jobs++;
        t.inputRows += data(file).length;
        t[read.has(i)?'afterRaw':'beforeRaw']++;
        t[listed?'afterList':'beforeList']++;
      }
      listed ||= batch.includes('L');
      for (const op of batch) if (op[0]==='E') read.add(op[1]);
    }
    assert.equal(jobMicros.length,jobs);
    const passed = row.outcome==='written' && equal(answer(p),row.values);
    t.passed += Number(passed);
    t.noRawPassed += Number(passed && !read.size);
  }
  t.framingBytes = t.bodyBytes-t.baseBytes-t.attachedBytes-t.rawWireBytes-t.listWireBytes-t.jobWireBytes;
  return t;
}

function verify(summary,part) {
  for (const [k,v] of Object.entries(aggregate(part))) assert.equal(summary[k],v,k);
}

test('K3: locked inputs, independent schedules and interrupted worker evidence', () => {
  for (const [file,hash] of Object.entries(hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+file,import.meta.url))),hash,file);
  }
  assert.deepEqual(rows.map(r=>[r.p,r.arm]),dry.cells);
  assert.deepEqual(dry.interrupted.map(r=>[r.status,r.directories,r.closed,r.verifiedFiles]),[[17,2,1,1],[17,2,1,1],[124,2,1,1]]);
  assert.equal(sum(dry.complete.map(r=>r.requests))+dry.stops.length+12,503);
  assert.equal(meta.astra_requests+meta.natural_tasks,0);
  assert.equal(meta.production_change || meta.provider_bill_verified,false);
});

test('the directory estimate is paid on every frame; taking an extra turn costs more than two such copies', () => {
  const length = {idle:1,raw:2,compute:2,catalog:3,stat:3,detail:3,allRead:2,allJobs:2,repeat:4,together:3};
  const {wireBytes:w} = dry;
  for (const [p,[m,d]] of pairs.entries()) {
    const i=rows.indexOf(m),j=rows.indexOf(d),increment=w.idle[i]-w.idle[j];
    assert.deepEqual(c.firstDelta[p],[-increment,d.frames[0].usage[0]-m.frames[0].usage[0]]);
    for (const [script,k] of Object.entries(length)) assert.equal(w[script][i]-w[script][j],increment*k);
    assert.ok(w.catalog[j]>w.compute[i]);
  }
});

test('all reports match independent arithmetic from original columns', () => {
  assert.equal(rows.length,16);
  for (const r of rows) {
    assert.deepEqual(r.values,answer(r.p));
    assert.ok(r.fileBytes>0 && !r.frames.at(-1).batch.length && r.outcome==='written');
  }
  assert.deepEqual([c.wins,c.losses,c.lessRaw,c.moreRaw],[[],[],[5],[1]]);
});

test('raw and directory copies, local inputs and charges reconcile for every registered subgroup', () => {
  for (const a of 'MD') {
    const part=rows.filter(r=>r.arm===a);
    verify(c.columns[a],part);
    for (const [k,ids] of Object.entries({named:[0,1],exported:[2,3],combined:[4,5],detail:[6],idle:[7],
      Dfirst:[0,2,4,6],Mfirst:[1,3,5,7]})) verify(c.groups[k][a],part.filter(r=>ids.includes(r.p)));
  }
  const t=aggregate(rows);
  assert.deepEqual([t.requests,t.total,t.nonCached,t.usdE7,elapsedMs-t.ms],[42,48472,25944,914336,2]);
  assert.deepEqual([t.jobs,t.inputRows,t.jobMicros,t.lists],[16,1280,7296,4]);
  assert.ok(rows.flatMap(r=>r.frames).every(({usage:[i,o,k,w,t,r]})=>i+o===t && k<=i && w===null && r!==null && r<=o));
});

test('in three projects D adds only an initial list; almost all persistent metadata reappears in the tool results', () => {
  const batches = row => row.frames.map(f=>f.batch);
  const extra = pairs.filter(([m,d])=>equal(d.frames[0].batch,['L']) && equal(batches(d).slice(1),batches(m)));
  assert.deepEqual(extra.map(([m])=>m.p),[2,3,4]);
  const [m,d] = [0,1].map(k=>aggregate(extra.map(pair=>pair[k])));
  assert.deepEqual([m.attachedBytes,d.listWireBytes],[4010,4003]);
  assert.deepEqual([d.bodyBytes-m.bodyBytes,d.nonCached-m.nonCached,d.ms-m.ms],[8203,664,3778]);
});

test('primary direction stays D minus M; the time test fails even on each one-project omission', () => {
  assert.equal(c.primary,'D-M');
  const reversals=[];
  for (const [p,rest] of c.omit.entries()) {
    const [m,d]=['M','D'].map(a=>aggregate(rows.filter(r=>r.arm===a && r.p!==p)));
    for (const key of Object.keys(rest)) assert.deepEqual(rest[key],[m[key],d[key]]);
    assert.ok(d.ms*10>m.ms*11);
    if (d.nonCached>m.nonCached) reversals.push(p);
  }
  assert.deepEqual(reversals,[5,6,7]);
  assert.deepEqual([c.quality,c.economy,c.timeWithinLimit,c.decision],[false,false,false,'NO_PROMOTION']);
});
