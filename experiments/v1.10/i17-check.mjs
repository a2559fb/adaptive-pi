import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { target } from './i16-project.mjs';
import { response } from './i16-sim.mjs';
import { paths, rehearsal, write } from './i17-sim.mjs';
import { run } from './i17-run.mjs';
import { workspace } from './i17-work.mjs';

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
const counts = { early: 24, late: 30, independent: 6, last: 36 };
const exportLocal = process.argv[2] === '--fixtures';
async function exercise(name) {
  const root = join(process.cwd(), String(name));
  mkdirSync(root);
  const events = [];
  let p, step, revoked = false, attempts = 0;
  const outcome = await run({ sdk, model, root, now: () => performance.now(), authorize: () => !revoked,
    append(e) {
      events.push(e);
      if (e.event === 'open') p = e.p;
      if (e.event === 'start') step = e.step;
    },
    transport(url, init) {
      assert.equal(String(url), 'https://fixture.invalid/v1/responses');
      assert.equal(init.redirect, 'error');
      attempts++;
      if (name === 'revoke') revoked = true;
      if (name === 'outside') return write('[rules]\ndigits=3\nstart=0', name);
      if (name === 'readOnly') return response([['files']]);
      if (name === 'text') return response({ done: true });
      if (name === 'invalid') return write('[rules]\ndigits=bad\nstart=0');
      if (name === 'revoke') return rehearsal('independent', p, step);
      if (paths.includes(name)) return rehearsal(name, p, step);
      return response([['files']], name);
    } });
  const count = kind => events.filter(x => x.event === kind).length;
  assert.equal(attempts, count('attempt'));
  assert.equal(events.at(-1).requests, attempts);
  if (paths.includes(name)) {
    assert.equal(outcome, 'complete', JSON.stringify(events.slice(-4)));
    assert.equal(attempts, counts[name]);
    assert.equal(count('split'), name === 'independent' ? 0 : 6);
    assert.equal(count('finish'), name === 'independent' ? 6 : 18);
    assert.equal(events.at(-1).spent, 628*attempts);
    for (const r of events.filter(e => e.event === 'finish')) assert.equal(r.outcome, 'written');
    assert.equal(readdirSync(root).filter(s => readdirSync(join(root, s)).includes('rules.ini')).length, count('finish'));
  } else if (['text', 'invalid', 'readOnly'].includes(name)) {
    assert.equal(outcome, 'complete');
    assert.equal(attempts, name === 'readOnly' ? 24 : 6);
    assert.ok(events.filter(x => x.event === 'finish').every(x => !x.artifact));
    assert.ok(!JSON.stringify(events).includes('digits=bad'));
  } else {
    assert.equal(outcome, 'hold');
    assert.equal(attempts, 1);
    assert.equal(count('http'), 1);
    assert.equal(count('finish')+count('mount'), 0);
    assert.deepEqual(readdirSync(join(root, '0-P')), []);
    if (name === 'duplicate') assert.equal(count('terminal'), 2);
  }
  if (exportLocal) console.log(JSON.stringify({ name, events }));
}
for (const name of [...paths, 'text', 'invalid', 'readOnly', 400, 503, 'cut', 'foreign', 'sum', 'missing', 'duplicate',
  'badTool', 'outside', 'revoke']) await exercise(name);

const owner = Object.freeze({ p: 0, arm: 'X' });
let granted = true;
const tree = workspace(process.cwd(), owner, k => k === owner && granted);
const batch = [['history']];
const results = await tree.materialize(batch);
const altered = [{ batch, results: [{ output: 'changed' }] }];
assert.throws(() => tree.frame(altered, model));
granted = false;
assert.throws(() => tree.frame([{ batch, results }], model));
await assert.rejects(tree.submit('[rules]\ndigits=5\nstart=0'));
granted = true;
const path = join(process.cwd(), '0-X', 'history.txt');
assert.ok(readFileSync(path).length > 0);
writeFileSync(path, 'replacement');
assert.throws(() => tree.frame([{ batch, results }], model));
const shared = workspace(process.cwd(), Object.freeze({ p: 1, arm: 'P' }), () => true);
await assert.rejects(shared.materialize([['outputs']]));
assert.deepEqual(readdirSync(join(process.cwd(), '1-P')), []);
if (!exportLocal) console.log('96 preflight requests; 3 non-deliveries, 10 stops; host access controls OK; network disabled');
