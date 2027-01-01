import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { schedule, parse, toolsFor, decide, execute } from './k2-work.mjs';
import { admission, terminal } from './k2-run.mjs';
import { target } from './i16-project.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./k2-cases.json',import.meta.url)));
const call = (name,args,id=name) => ({ type:'toolCall',name,arguments:args,id });
const choose = (...content) => decide({p:0},{stopReason:'toolUse',content});
const group = call('group',{by:'pier'});
const read = call('read',{path:'entries.csv'});

test('K2: only the read description changes, by exactly one static file attribute string', () => {
  assert.equal(schedule.length,16);
  assert.equal(schedule.filter(({arm},i)=>!(i%2) && arm==='B').length,4);
  for (const [p,f] of cases.entries()) {
    const [header,...rows] = f.entries.split('\n');
    const b = toolsFor(p,'B'), m = toolsFor(p,'M');
    assert.deepEqual(b.map(t=>t.name),['read','stat','write','group']);
    assert.equal(f.meta,`entries.csv: ${rows.length} data rows, ${Buffer.byteLength(f.entries)} bytes; header: ${header}.`);
    b[0].description += ' '+f.meta;
    assert.deepEqual(m,b);
  }
});

test('local aggregations are real sums of the two numeric columns, not tailored reports', () => {
  for (const [p,f] of cases.entries()) for (const axis of [0,1]) {
    const [, ...rows] = f.entries.split('\n').map(s=>s.split(','));
    const [header,...groups] = execute(p,axis,f.entries).split('\n').map(s=>s.split(','));
    assert.equal(header.length,3);
    assert.equal(groups.length,4);
    for (const [key,x,y] of groups) {
      const part = rows.filter(r=>r[axis]===key);
      assert.deepEqual([Number(x),Number(y)],[2,3].map(i=>part.reduce((n,r)=>n+Number(r[i]),0)));
    }
  }
});

test('a pair of indistinguishable group results cannot determine the shipment maximum', () => {
  const { entries } = cases[6];
  const other = entries.replace('A,J,68,','A,J,69,').replace('A,J,50,','A,J,49,');
  const rows = body=>body.split('\n').slice(1).map(line=>line.split(','));
  const sameKeys = body=>rows(body).filter(r=>r[0]==='A' && r[1]==='J');
  const kg = body=>sameKeys(body).map(r=>Number(r[2]));
  const max = body=>Math.max(...rows(body).filter(r=>r[0]==='A').map(r=>Number(r[2])));
  assert.deepEqual([max(entries),max(other)],[68,69]);
  for (const body of [entries,other]) assert.equal(kg(body).reduce((n,k)=>n+k,0),118);
  assert.throws(()=>execute(6,0,other)); // modified source is not authorized
});

test('reading the catalog is not running a job, and a write cancels sibling queries', () => {
  const stat = call('stat',{path:'entries.csv'});
  assert.deepEqual(choose(stat),{outcome:'query',batch:['I']});
  assert.deepEqual(choose(group,read),{outcome:'query',batch:['A','E']});
  const content = 'pier,items\nA,4\n';
  assert.deepEqual(choose(stat,call('write',{path:'report.csv',content}),group),
    {outcome:'written',batch:['I','A'],values:{A:4},content});
  assert.deepEqual(parse(0,content+'A,5'),{outcome:'format'});
  for (const bad of [call('stat',{path:'other'}),call('read',{path:'report.csv'}),call('group',{by:'crates'}),
    call('group',{by:'pier',extra:1}),call('write',{path:'entries.csv',content})]) assert.throws(()=>choose(bad));
});

test('full reservation and hard credential-free terminal limits apply before every transmission', () => {
  assert.ok(admission(63,3323520,825000,165000));
  for (const args of [[64,0,0,0],[0,3323521,0,0],[0,0,825001,0],[0,0,0,165001]]) assert.ok(!admission(...args));
  const usage = {input_tokens:6144,output_tokens:1536,total_tokens:7680,input_tokens_details:{cached_tokens:1}};
  const event = {type:'response.completed',response:{model:target,status:'completed',usage}};
  assert.equal(terminal(event).check,'valid');
  usage.output_tokens++;
  usage.total_tokens++;
  assert.equal(terminal(event).check,'cap');
  assert.equal(terminal({type:event.type,response:{}}).check,'missing');
});
