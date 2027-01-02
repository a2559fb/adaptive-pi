import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { target } from './i16-project.mjs';
import { scripts, rehearsal, batch } from './k7-sim.mjs';
import { run } from './k7-run.mjs';
import { workspace, names } from './k7-work.mjs';

assert.ok(process.permission?.has('net') === false && !process.permission.has('child'));
assert.equal(process.env.HOME, process.cwd());
process.umask(0o077);
globalThis.fetch = () => { process.exit(14); };
const sdk = await ModelRuntime.create({ authPath: join(process.cwd(), 'empty'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
sdk.registerProvider('lab', { api: 'openai-responses', apiKey: 'fixture-only', baseUrl: 'https://fixture.invalid/v1',
  models: [{ id: target, name: target, reasoning: true, input: ['text'], maxTokens: 2048, contextWindow: 32000,
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } }] });
const model = sdk.getPhysicalModel('lab', target);

const stops = [400,503,'cut','missing','sum','duplicate','foreign','badTool','outside','parameters','revoke'];
const special = process.argv[2];
const partial = ['partial','abort','deadline'].includes(special);
const list = partial ? [special] : [...Object.keys(scripts),'mixed','exhaust',...stops];
for (const name of list) {
  const root = join(process.cwd(),String(name));
  mkdirSync(root);
  let current, step, denied = false, sent = 0;
  const events = [];
  const result = await run({ sdk,model,root,authorize:key => !denied && current.p===key.p && current.arm===key.arm,
    now:()=>performance.now(),append(e) {
      events.push(e);
      if (e.event==='open') current=e;
      if (e.event==='start') step=e.step;
    },
    transport(url,init) {
      assert.equal(String(url),'https://fixture.invalid/v1/responses');
      assert.equal(init.redirect,'error');
      sent++;
      if (partial && sent===4) {
        if (name==='deadline') {
          writeFileSync('pending.json', JSON.stringify({name,events}), {flag:'wx',mode:0o600});
          return new Promise(()=>setInterval(()=>{},1000)); // the outer watchdog must kill this process
        }
        if (name==='abort') throw new Error('fixture interrupted');
        return rehearsal(503,current,step);
      }
      if (name==='revoke') denied=true;
      return rehearsal(denied?'together':name==='deadline'?'partial':name,current,step);
    } });
  const count = key => events.filter(e => e.event===key).length;
  assert.equal(sent,events.at(-1).requests);
  if (partial) {
    assert.equal(result,'hold');
    assert.equal(count('finish'),1);
    assert.equal(sent,4);
    process.exitCode=17; // the external witness must still run
  } else if (stops.includes(name)) {
    assert.equal(result,'hold');
    assert.equal(sent,1);
    assert.equal(count('http'),1);
    assert.equal(count('terminal'), name==='duplicate'?2:[400,503,'cut'].includes(name)?0:1);
    assert.equal(count('finish')+count('job')+count('result'),0);
    assert.deepEqual(readdirSync(join(root,'0-P')).sort(),names(0,'P'));
  } else {
    assert.equal(result,'complete',JSON.stringify(events.slice(-3)));
    const expected = name==='exhaust'?['L','L','L']:scripts[name]??[];
    assert.equal(sent,16*(expected.length+1));
    const done = events.filter(e=>e.event==='open').flatMap(({p,arm})=>expected.flatMap(s=>batch(s,p,arm)));
    assert.deepEqual(events.filter(e=>e.event==='result').map(e=>e.code),done);
    assert.equal(count('job'),done.filter(x=>'AB'.includes(x[0])).length);
    assert.equal(events.at(-1).spent,628*sent);
    assert.equal(count('finish'),16);
    assert.ok(events.filter(e => e.event==='finish').every(e=>e.outcome===(name==='exhaust'?'exhausted':'written')));
  }
  console.log(JSON.stringify({name,events}));
}
if (!partial) {
  const owner = Object.freeze({p:0,arm:'F'});
  let granted=true, jobs=0;
  const w = workspace(process.cwd(),owner,k=>granted && k===owner);
  const signal = new AbortController().signal;
  function emit(key) { if (key==='job') jobs++; }
  const info = await w.perform('L',0,0,signal,emit);
  const body = w.frame([[info]],model).expected.input.at(-1).output;
  assert.ok(body.includes(names(0,'F')[2]));
  assert.equal(jobs,0);
  const job = await w.perform('A2',1,0,signal,emit);
  const prior=[[info],[job]];
  const other = workspace(process.cwd(),Object.freeze({p:0,arm:'P'}),()=>true);
  assert.throws(()=>other.frame(prior,model));
  await assert.rejects(other.perform('E2',0,0,signal,emit));
  await assert.rejects(w.perform('A1',0,0,signal,emit));
  assert.throws(()=>w.frame([[structuredClone(info)]],model));
  for (let i=0;i<3;++i) w.frame(prior,model);
  assert.throws(()=>w.frame([[job],[info]],model));
  assert.throws(()=>w.frame([[info,info]],model));
  granted=false;
  assert.throws(()=>w.frame(prior,model));
  await assert.rejects(w.perform('A2',1,0,signal,emit));
  await assert.rejects(w.perform('L',0,0,signal,emit));
  granted=true;
  writeFileSync(join(process.cwd(),'0-F',names(0,'F')[2]),'changed');
  assert.throws(()=>w.frame(prior,model));
  assert.equal(jobs,1);
}
