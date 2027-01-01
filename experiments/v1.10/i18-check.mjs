import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { target } from './i16-project.mjs';
import { scripts, rehearsal } from './i18-sim.mjs';
import { run } from './i18-run.mjs';
import { workspace } from './i18-work.mjs';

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
for (const name of [...Object.keys(scripts), 'mixed', ...stops]) {
  const root = join(process.cwd(), String(name));
  mkdirSync(root);
  let current, step, denied = false, sent = 0;
  const events = [];
  const result = await run({ sdk, model, root, authorize: key => !denied && current.p === key.p && current.arm === key.arm,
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
      return rehearsal(denied ? 'together' : name, current.p, step);
    } });
  assert.equal(sent, events.at(-1).requests);
  const count = kind => events.filter(e => e.event === kind).length;
  if (stops.includes(name)) {
    assert.equal(result, 'hold');
    assert.equal(sent, 1);
    assert.equal(count('http'), 1);
    assert.equal(count('terminal'), name === 'duplicate' ? 2 : [400, 503, 'cut'].includes(name) ? 0 : 1);
    assert.equal(count('finish')+count('preview')+count('results'), 0);
    assert.deepEqual(readdirSync(join(root,'0-N')), []);
  } else {
    assert.equal(result, 'complete', JSON.stringify(events.slice(-4)));
    const batches = scripts[name] ?? [];
    assert.equal(sent, 16*(1+batches.length));
    assert.equal(count('preview'), 16*batches.flat().filter(c => c === 'V').length);
    assert.equal(events.at(-1).spent, 628*sent);
    assert.equal(count('finish'), 16);
    assert.ok(events.filter(e => e.event === 'finish').every(e => e.outcome === 'written'));
    const opens = events.filter(e => e.event === 'open');
    for (const e of opens) assert.ok(readFileSync(join(root,e.p+'-'+e.arm,'rules.ini')).length > 0);
  }
  console.log(JSON.stringify({ name, events }));
}

const owner = Object.freeze({ p: 0, arm: 'R' });
let granted = true, computes = 0;
const tree = workspace(process.cwd(), owner, k => k === owner && granted);
const batch = ['H','V'];
const again = () => tree.materialize(batch, new AbortController().signal, () => computes++);
const results = await again();
assert.equal(computes, 1);
assert.equal(JSON.parse(results[0].output).history, results[1].output);
const prior = [{ batch, results }];
for (let n = 0; n < 3; ++n) tree.frame(prior,model);
assert.equal(computes, 1);
const altered = structuredClone(prior);
altered[0].results[1].output = 'other';
assert.throws(() => tree.frame(altered, model));
granted = false;
assert.throws(() => tree.frame(prior, model));
await assert.rejects(again());
granted = true;
writeFileSync(join(process.cwd(),'0-R','history.txt'), 'changed');
assert.throws(() => tree.frame(prior, model));
assert.equal(computes, 1);
