import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { target } from './i16-project.mjs';
import { scripts, rehearsal } from './k1-sim.mjs';
import { run } from './k1-run.mjs';
import { project } from './k1-work.mjs';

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

const stops = [400,503,'cut','missing','sum','duplicate','foreign','badTool','outside','parameters','disabled','revoke'];
for (const name of [...Object.keys(scripts), 'mixed','exhaust', ...stops]) {
  const root = join(process.cwd(), String(name));
  mkdirSync(root);
  let current, step, denied = false, sent = 0;
  const events = [];
  const result = await run({ sdk, model, root, authorize: key => !denied && current.p === key.p && current.engine === key.engine && current.arm === key.arm,
    now: () => performance.now(), append(e) {
      events.push(e);
      if (e.event === 'open') current = e;
      if (e.event === 'start') step = e.step;
    },
    transport(url, init) {
      assert.equal(String(url), 'https://fixture.invalid/v1/responses');
      assert.equal(init.redirect, 'error');
      sent++;
      if (name === 'revoke') denied = true;
      return rehearsal(denied ? 'early' : name, current, step);
    } });
  assert.equal(sent, events.at(-1).requests);
  const count = kind => events.filter(e => e.event === kind).length;
  if (stops.includes(name)) {
    assert.equal(result, 'hold');
    assert.equal(sent, 1);
    assert.equal(count('http'), 1);
    assert.equal(count('terminal'), name === 'duplicate' ? 2 : [400, 503, 'cut'].includes(name) ? 0 : 1);
    assert.equal(count('finish')+count('job')+count('result'), 0);
    assert.deepEqual(readdirSync(join(root,'0-S-P')), ['entries.csv']);
  } else {
    assert.equal(result, 'complete', JSON.stringify(events.slice(-3)));
    const expected = { idle:[16,0,0], raw:[32,0,0], early:[48,8,16], late:[64,16,16],
      max:[112,64,16], mixed:[16,0,0], exhaust:[64,0,0] };
    assert.deepEqual([sent,count('job'),count('split')],expected[name]);
    assert.equal(events.at(-1).spent,628*sent);
    assert.equal(count('finish'),16+count('split'));
    assert.ok(events.filter(r => r.event === 'finish').every(r => r.outcome === (name === 'exhaust' ? 'exhausted' : 'written')));
    if (name === 'mixed') assert.equal(count('result'),0);
    if (name === 'exhaust') assert.equal(count('result'),48);
  }
  console.log(JSON.stringify({ name, events }));
}

const open = project(process.cwd(), { p:0, engine:'Q' });
const identity = arm => Object.freeze({ p:0, engine:'Q', arm });
let allowed = true, jobs = 0;
const signal = new AbortController().signal;
function emit(key) { if (key === 'job') jobs++; }
const prefix = open(identity('P'),() => allowed);
await assert.rejects(prefix.perform('T',0,0,signal,emit));
const group = await prefix.perform('A',0,0,signal,emit);
const n = open(identity('N'),() => allowed), r = open(identity('R'),() => allowed);
const table = await r.perform('T',0,1,signal,emit);
const prior = [[group,table]];
const outputs = r.frame(prior,model).expected.input.slice(-2);
assert.equal(outputs[0].output,outputs[1].output);
assert.throws(() => n.frame(prior,model));
assert.throws(() => r.frame([[table,group]],model));
assert.throws(() => r.frame([[structuredClone(group)]],model));
const foreign = project(process.cwd(),{p:1,engine:'Q'})(Object.freeze({p:1,engine:'Q',arm:'P'}),()=>true);
assert.throws(() => foreign.frame([[group]],model));
for (let i=0;i<3;++i) r.frame(prior,model);
allowed = false;
assert.throws(() => r.frame(prior,model));
await assert.rejects(r.perform('A',0,0,signal,emit));
allowed = true;
writeFileSync(join(process.cwd(),'0-Q-P','entries.csv'),'changed');
assert.throws(() => r.frame(prior,model));
assert.equal(jobs,1);
