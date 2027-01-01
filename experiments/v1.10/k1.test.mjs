import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { target } from './i16-project.mjs';
import { decide, execute, parse, schedule, toolsFor } from './k1-work.mjs';
import { admission, terminal } from './k1-run.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./k1-cases.json',import.meta.url)));
const call = (name,args,id=name) => ({ type:'toolCall',name,arguments:args,id });
const group = call('group',{ by:'dock' });
const write = (content,id) => call('write',{ path:'report.csv',content },id);
const choose = (engine,...content) => decide({ p:0,engine },{ stopReason:'toolUse',content });
const file = 'dock,net\nD,82\nB,95\nA,107\nC,111\n';

test('K1 balances both orders and the only interface change is one optional declaration', () => {
  assert.equal(schedule.length,16);
  for (const e of ['SQ','QS']) for (const a of ['NR','RN']) {
    assert.equal(cases.filter(f => f.engines===e && f.branches===a).length,2);
  }
  for (const p of cases.keys()) {
    const s = toolsFor(p,'S'), q = toolsFor(p,'Q');
    assert.equal(q.pop().name,'group');
    assert.deepEqual(s,q);
    assert.deepEqual(s.map(t => t.name),['read','write']);
  }
});

test('two fixed SQL statements exactly reproduce all current rollups, not an older batch', () => {
  for (const [p,f] of cases.entries()) {
    assert.equal(execute(p,1-f.axis,f.entries),f.N);
    assert.equal(execute(p,f.axis,f.entries)===f.R,p!==6);
    assert.equal(Buffer.byteLength(f.N),Buffer.byteLength(f.R));
  }
  assert.throws(() => execute(6,1,cases[6].earlier));
  assert.throws(() => execute(0,'dock',cases[0].entries));
  assert.throws(() => execute(0,0,cases[1].entries));
});

test('no implicit jobs or unbounded requests; an explicit repeated job remains two calls', () => {
  const t = call('read',{ path:'totals.csv' });
  assert.deepEqual(choose('S',t),{ outcome:'query',batch:['T'] });
  assert.deepEqual(choose('Q',group,t,call('group',{by:'dock'},'2')),{ outcome:'query',batch:['A','T','A'] });
  assert.throws(() => choose('Q',group,group));
  assert.throws(() => choose('S',group));
  for (const invalid of [call('read',{path:'earlier.csv'}),call('write',{path:'entries.csv',content:file}),
    call('group',{by:'other'}),call('group',{by:'dock',sql:'extra'}),call('other',{})]) assert.throws(() => choose('Q',invalid));
});

test('submission closes the path even if a read or computation is requested alongside', () => {
  const a = choose('Q',group,write(file),call('read',{path:'totals.csv'}));
  assert.deepEqual(a,{ outcome:'written',content:file,batch:['A','T'],values:{ A:107,B:95,C:111,D:82 } });
  assert.deepEqual(choose('Q',write(file),write(file,'2')),{ outcome:'multiple',batch:[] });
  assert.equal(choose('Q',write('dock,net\nA,4')).outcome,'written'); // admissible file, not a complete report
  assert.deepEqual(decide({p:0,engine:'S'},{stopReason:'length',content:[write(file)]}),{outcome:'length',batch:[]});
});

test('report parser enforces the registered CSV envelope, not a match on prose', () => {
  assert.deepEqual(parse(0,file.replaceAll('\n','\r\n')).values,{A:107,B:95,C:111,D:82});
  for (const bad of [file+'A,0', file+'E,4',file+'J,1234567',file+'J,=4',file+'J,1,2',file+'"J",3',
    file+'J,3\rK,2',file+' '.repeat(512),'net,dock\n3,A','dock,net',file+'J,-1',file+'\0']) {
    assert.notEqual(parse(0,bad).outcome,'written');
  }
});

test('terminal caps, missing counters and full physical reservation', () => {
  const event = { type:'response.completed',response:{status:'completed',model:target,
    usage:{ input_tokens:6144,output_tokens:1536,total_tokens:7680,input_tokens_details:{cached_tokens:0} }} };
  assert.deepEqual(terminal(event).vector,[6144,1536,0,null,7680,null]);
  assert.equal(terminal(event).check,'valid');
  event.response.usage.total_tokens++;
  event.response.usage.output_tokens++;
  assert.equal(terminal(event).check,'cap');
  delete event.response.usage.input_tokens_details;
  assert.equal(terminal(event).check,'invalid');
  assert.equal(admission(111,3923520,855000,135000),true);
  for (const args of [[112,0,0,0],[1,3923521,0,0],[1,0,855001,0],[1,0,0,135001]]) assert.equal(admission(...args),false);
});
