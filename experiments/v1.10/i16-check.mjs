// Launched in an empty directory with no network or subprocess permission.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { run } from './i16-run.mjs';
import { target } from './i16-project.mjs';
import { rehearsal, response } from './i16-sim.mjs';

assert.ok(process.permission?.has('net') === false && !process.permission.has('child'));
assert.equal(process.env.HOME, process.cwd());
globalThis.fetch = () => { process.exit(14); };
const sdk = await ModelRuntime.create({ authPath: join(process.cwd(), 'empty'), modelsPath: null,
  allowModelNetwork: false, refreshOnCreate: false });
const provider = 'lab';
sdk.registerProvider(provider, { api: 'openai-responses', apiKey: 'fixture-only', baseUrl: 'https://controlled.invalid/v1',
  models: [{ id: target, name: target, reasoning: true, input: ['text'], maxTokens: 2048, contextWindow: 32000,
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } }] });
const model = sdk.getPhysicalModel(provider, target);

async function exercise(protocol, gate, issue) {
  const rows = [];
  let row, revoked = false;
  const result = await run({ sdk, model, protocol, gate, now: () => performance.now(), authorize: () => !revoked,
    append: r => { rows.push(r); if (r.event === 'start') row = r; },
    transport: async (url, init) => {
      assert.equal(String(url), 'https://controlled.invalid/v1/responses');
      assert.equal(init.redirect, 'error');
      const body = JSON.parse(init.body);
      assert.equal(body.tools.length, 1);
      assert.ok(!init.body.includes('private_'));
      if (issue === 'revoke') revoked = true;
      if (issue) return response(issue === 'badTool' ? [['files']] : { style: '24h' }, issue);
      return rehearsal(gate, protocol, row);
    } });
  if (issue === 400 || issue === 422) assert.equal(result, 'rejected');
  else if (issue) assert.equal(result, 'hold');
  else {
    assert.equal(result, 'complete', JSON.stringify(rows.slice(-8)));
    assert.equal(rows.filter(x => x.event === 'finish').length, gate ? 1 : 28);
    assert.equal(rows.at(-1).requests, gate ? 1 : 84);
  }
  if (issue) {
    assert.equal(rows.find(x => x.event === 'http').status, typeof issue === 'number' ? issue : 200);
    assert.equal(rows.filter(x => x.event === 'terminal').length,
      typeof issue === 'number' || issue === 'cut' ? 0 : issue === 'duplicate' ? 2 : 1);
    assert.equal(rows.at(-1).requests, 1);
    assert.ok(!rows.some(x => ['finish', 'reads'].includes(x.event)));
  }
}
for (const protocol of ['native', 'snapshot']) {
  await exercise(protocol, true);
  await exercise(protocol, false);
}
for (const issue of [400, 422, 503, 'cut', 'foreign', 'missing', 'sum', 'duplicate', 'badTool', 'revoke']) {
  await exercise('native', true, issue);
}
console.log('170 local success-path transports; 10 stop controls; network disabled');
