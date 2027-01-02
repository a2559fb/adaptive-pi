import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { schedule, parse, decide, execute, toolsFor, tool, directory, info, names } from './k3-work.mjs';
import { admission, terminal } from './k3-run.mjs';
import { target } from './i16-project.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./k3-cases.json',import.meta.url)));
const call = (op,id='0') => ({type:'toolCall',id,...op});
const choose = (...content) => decide({p:0},{stopReason:'toolUse',content});

test('K3 isolates visibility, not access: file names and both group keys remain public in D', () => {
  assert.equal(schedule.length,16);
  assert.equal(schedule.filter(({arm},i)=>!(i%2) && arm==='D').length,4);
  for (const [p,f] of cases.entries()) {
    const d = toolsFor(p,'D'), m = toolsFor(p,'M');
    assert.deepEqual(d.map(t=>t.name),['read','stat','ls','write','group']);
    assert.deepEqual(d[4].parameters.properties.by.enum, f.files[0].csv.split(',').slice(0,2));
    for (const j of [0,1,4]) assert.deepEqual(d[j].parameters.properties.path.enum,names(p));
    assert.equal(directory(p),f.files.map(({csv,name},i)=>{
      const [header,...rows] = csv.split('\n');
      const line = `${name}: ${rows.length} data rows, ${Buffer.byteLength(csv)} bytes; header: ${header}.`;
      assert.equal(line,info(p,i));
      return line;
    }).join('\n'));
    d[0].description += ' '+directory(p);
    assert.deepEqual(d,m);
  }
});

test('both SQLite axes of each of 64 files match per-row arithmetic', () => {
  for (const [p,f] of cases.entries()) for (const [i,{csv}] of f.files.entries()) {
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
    assert.throws(()=>execute(p,(i+1)%8,0,csv));
    assert.throws(()=>execute(p,i,'plant',csv));
  }
});

test('all eight tables, duplicate operations and simultaneous reads are legal', () => {
  for (const k of 'EIAB') {
    const batch = names(0).map((_,i)=>k+i);
    const actions = batch.map((x,i)=>call(tool(0,x),String(i)));
    assert.deepEqual(choose(...actions),{outcome:'query',batch});
    assert.throws(()=>choose(...actions,call(tool(0,'L'),'8')));
  }
  const group = tool(0,'A4');
  assert.deepEqual(choose(call(group),call(group,'1'),call(tool(0,'E4'),'2')).batch,['A4','A4','E4']);
  assert.throws(()=>choose(call(group),call(group)));
});

test('the directory is not a file or an executable path', () => {
  for (const op of [
    {name:'ls',arguments:{path:'..'}},{name:'stat',arguments:{path:'.'}},
    {name:'read',arguments:{path:'report.csv'}},{name:'group',arguments:{path:'packing.csv',by:'cartons'}},
    {name:'write',arguments:{path:'packing.csv',content:'text'}}
  ]) assert.throws(()=>choose(call(op)));
  assert.throws(()=>tool(0,'E8'));
});

test('first submission ends the task without running sibling queries', () => {
  const content = 'plant,units\nA,13\n';
  const write = {name:'write',arguments:{path:'report.csv',content}};
  assert.deepEqual(choose(call(tool(0,'L')),call(write,'1'),call(tool(0,'A4'),'2')),
    {outcome:'written',batch:['L','A4'],values:{A:13},content});
  assert.equal(choose(call(write),call(write,'1')).outcome,'multiple');
  assert.equal(parse(0,content+'A,2').outcome,'format');
  assert.equal(parse(0,content+'B,=1').outcome,'format');
  assert.equal(parse(0,content+' '.repeat(512)).outcome,'characters');
});

test('the expanded wire limit is backed by a full per-turn reservation, not by zero placeholders', () => {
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
