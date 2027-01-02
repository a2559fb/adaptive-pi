import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest } from './i16-project.mjs';
import { toolsFor } from './k7-work.mjs';
import { answer } from './k7-answer.mjs';

const load = f => JSON.parse(readFileSync(new URL(f,import.meta.url)));
const fix = load('./k7-cases.json');
const dry = load('../data/v1.10/k7-preflight.json');
const stopped = load('../data/v1.10/k7-live.json');

test('K7 arithmetic for each hidden file is reproducible independently of tool use', () => {
  const cwd = fileURLToPath(new URL('.',import.meta.url));
  const py = spawnSync('python3',['-I','-B','-c',`import sys,json
sys.path.insert(0,'.')
from k7_oracle import expected
print(json.dumps([expected(p) for p in range(8)]))`],{cwd,encoding:'utf8'});
  assert.equal(py.status,0);
  assert.deepEqual(fix.cases.map(answer),JSON.parse(py.stdout));
});

test('K7 separates fixtures, interrupted transport and unobserved deliveries', () => {
  assert.equal(dry.complete.length,12);
  assert.equal(dry.complete.reduce((s,x)=>s+x.requests,0),464);
  assert.equal(dry.complete.reduce((s,x)=>s+x.jobs,0),160);
  assert.equal(dry.stops.length,11);
  assert.deepEqual(dry.interrupted.map(x=>x.status),[17,17,124]);
  assert.equal(dry.model_requests,0);
  assert.equal(stopped.decision,'HOLD_INCOMPLETE');
  assert.equal(stopped.plannedStarts,16);
  assert.equal(stopped.openedStarts,1);
  assert.equal(stopped.attempts,1);
  assert.equal(stopped.settled,0);
  assert.equal(stopped.unknown,1);
  assert.deepEqual(stopped.disk,{status:1,directories:1,closed:0,sources:2,files:[]});
  const r = stopped.interrupted;
  assert.deepEqual(r.cell,[0,'P']);
  assert.equal(r.sdkStop,'error');
  assert.deepEqual(r.sdkVector,[0,0,0,0,0,0]);
  assert.deepEqual(r.timesMs,[1,2,134,147,148]);
  for (const v of [r.http,r.terminal,r.usage,r.usdE7,r.delivery,stopped.totalTokens,
    stopped.usdE7,stopped.fullComparison]) assert.equal(v,null);
});

test('K7 first body matches the dry fixture without future history or hidden verification', () => {
  const input = [{ role:'developer',content:fix.system },
    {role:'user',content:[{type:'input_text',text:fix.cases[0].task}]}];
  const body = JSON.stringify({model:'Kimi-K3.1-Pro',input,stream:true,store:false,max_output_tokens:1536,
    tools:toolsFor(0,'P').map(t=>({type:'function',...t})),reasoning:{effort:'low',summary:'auto'},
    include:['reasoning.encrypted_content']});
  assert.equal(Buffer.byteLength(body),stopped.interrupted.bytes);
  assert.equal(dry.wireBytes.idle[0],stopped.interrupted.bytes);
  assert.equal(digest(body),'a85ec66d66e042944a18e49d936c0001d174518ab9ed7bc586f88b1cffabab96');
  for (const [name,hash] of Object.entries(stopped.hashes)) {
    assert.equal(digest(readFileSync(new URL('../../'+name,import.meta.url))),hash);
  }
});
