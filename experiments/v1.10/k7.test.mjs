import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { schedule, parse, decide, execute, toolsFor, tool, directory, info, names } from './k7-work.mjs';
import { admission, terminal } from './k7-run.mjs';
import { target } from './i16-project.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./k7-cases.json',import.meta.url)));
const call = (op,id='0') => ({type:'toolCall',id,...op});
const choose = (...content) => decide({p:0,arm:'F'},{stopReason:'toolUse',content});

const old = JSON.parse(readFileSync(new URL('./k7-saved.json',import.meta.url)));

test('P keeps the entire patch; F adds exactly one CSV to three parameter sets', () => {
  assert.equal(schedule.length,16);
  assert.equal(schedule.filter(({arm},i)=>!(i%2) && arm==='P').length,4);
  for (const [p,f] of cases.entries()) {
    const left = toolsFor(p,'P'), right = structuredClone(toolsFor(p,'F'));
    assert.deepEqual(left.map(t=>t.name),['read','stat','ls','write','group']);
    assert.deepEqual(names(p,'P'),[f.current.name,old[p].name]);
    assert.deepEqual(names(p,'F'),[...names(p,'P'),f.previous.name]);
    assert.deepEqual(left[4].parameters.properties.path.enum, [f.current.name]);
    for (const j of [0,1,4]) {
      const opts = right[j].parameters.properties.path.enum;
      assert.equal(opts.at(-1),f.previous.name);
      right[j].parameters.properties.path.enum = opts.slice(0,-1);
    }
    assert.deepEqual(left,right);
    assert.equal(old[p].patch.split('@@\n')[1].split('\n\\ No newline')[0].split('\n')
      .map(s=>s.slice(1)).join('\n'),f.previous.csv);
    assert.equal(info(p,1),old[p].name+': '+Buffer.byteLength(old[p].patch)+' bytes.');
    assert.equal(directory(p,'F'),directory(p,'P')+'\n'+info(p,2));
  }
});

test('both SQLite axes of each of 16 files match per-row arithmetic', () => {
  for (const [p,f] of cases.entries()) for (const [i,{csv}] of [[0,f.current],[2,f.previous]]) {
    const [labels,...rows] = csv.split('\n').map(s=>s.split(','));
    for (const axis of [0,1]) {
      const [header,...groups] = execute(p,i,axis,csv).split('\n').map(s=>s.split(','));
      assert.deepEqual(header,[labels[axis],...labels.slice(2)]);
      assert.equal(groups.length,4);
      for (const [key,x,y] of groups) {
        const part = rows.filter(r=>r[axis]===key);
        assert.deepEqual([Number(x),Number(y)],[2,3].map(j=>part.reduce((n,r)=>n+Number(r[j]),0)));
      }
    }
    assert.throws(()=>execute(p,2-i,0,csv));
    assert.throws(()=>execute(p,i,'plant',csv));
  }
});

test('no implicit patch execution, sibling mount or unknown group key', () => {
  for (const code of ['A1','B1','E3','I3']) assert.throws(()=>tool(0,'F',code));
  for (const code of ['A2','B2','E2','I2']) {
    assert.throws(()=>tool(0,'P',code));
    assert.throws(()=>decide({p:0,arm:'P'},{stopReason:'toolUse',content:[call(tool(0,'F',code))]}));
  }
  assert.throws(()=>execute(0,1,0,old[0].patch));
  assert.throws(()=>choose(call({name:'group',arguments:{path:'march.patch',by:'farm'}})));
  assert.throws(()=>choose(call({name:'group',arguments:{path:'march.csv',by:'red'}})));
});

test('duplicates and simultaneous reads are legal within the turn cap', () => {
  const batch = ['A2','E0','L','B0','I1','E1','E2','A2'];
  const actions = batch.map((x,i)=>call(tool(0,'F',x),String(i)));
  assert.deepEqual(choose(...actions),{outcome:'query',batch});
  assert.throws(()=>choose(...actions,call(tool(0,'F','L'),'8')));
  assert.throws(()=>choose(actions[0],actions[0]));
});

test('the directory is not a file or an executable path', () => {
  for (const op of [
    {name:'ls',arguments:{path:'..'}},{name:'stat',arguments:{path:'.'}},
    {name:'read',arguments:{path:'report.csv'}},{name:'group',arguments:{path:'packing.csv',by:'cartons'}},
    {name:'write',arguments:{path:'packing.csv',content:'text'}}
  ]) assert.throws(()=>choose(call(op)));
  assert.throws(()=>tool(0,'F','E8'));
});

test('first submission ends the task without running sibling queries', () => {
  const content = 'farm,boxes\nA,13\n';
  const write = {name:'write',arguments:{path:'report.csv',content}};
  assert.deepEqual(choose(call(tool(0,'F','L')),call(write,'1'),call(tool(0,'F','A2'),'2')),
    {outcome:'written',batch:['L','A2'],values:{A:13},content});
  assert.equal(choose(call(write),call(write,'1')).outcome,'multiple');
  assert.equal(parse(0,content+'A,2').outcome,'format');
  assert.equal(parse(0,content+'B,=1').outcome,'format');
  assert.equal(parse(0,content+' '.repeat(512)).outcome,'characters');
});

test('the wire limit is backed by a full per-turn reservation, not by zero placeholders', () => {
  assert.ok(admission(63,3282560,825000,165000));
  for (const args of [[64,0,0,0],[0,3282561,0,0],[0,0,825001,0],[0,0,0,165001]]) assert.ok(!admission(...args));
  const usage = {input_tokens:8192,output_tokens:1536,total_tokens:9728,input_tokens_details:{cached_tokens:0}};
  const e = {type:'response.completed',response:{model:target,status:'completed',usage}};
  assert.equal(terminal(e).check,'valid');
  usage.input_tokens++; usage.total_tokens++;
  assert.equal(terminal(e).check,'cap');
  usage.input_tokens = usage.output_tokens = usage.total_tokens = 0;
  assert.equal(terminal(e).check,'inconsistent');
  assert.equal(terminal({type:e.type,response:{}}).check,'missing');
});
