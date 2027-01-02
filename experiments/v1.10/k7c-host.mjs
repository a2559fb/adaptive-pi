import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { target } from './i16-project.mjs';
import { solve } from './k7c-solve.mjs';
import { run } from './k7-run.mjs';
import { tool } from './k7-work.mjs';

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

const plans = JSON.parse(readFileSync(new URL('./k7c-cases.json',import.meta.url)));
const root = join(process.cwd(), 'cells');
mkdirSync(root);
const save = data => writeFileSync('events.jsonl', JSON.stringify(data)+'\n', { flag:'a',mode:0o600 });
let owner, step;

function response(ops) {
  const items = ops.map(({name,arguments:args},i)=>({
    type:'function_call',id:'fc_'+i,call_id:'local_'+i,name,arguments:JSON.stringify(args)
  }));
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const events = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
  events.push({ type: 'response.completed', response: { status: 'completed', output: items, model: target, usage } });
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

const outcome = await run({
  sdk, model, root, now: () => performance.now(),
  authorize: key => owner.p===key.p && owner.arm===key.arm,
  append(e) {
    if (e.event === 'open') owner = e;
    if (e.event === 'start') step = e.step;
    save(e);
  },
  transport(url, init) {
    assert.equal(String(url),'https://fixture.invalid/v1/responses');
    assert.equal(init.redirect,'error');
    const { p, arm } = owner, actions = plans[arm][p];
    const { input } = JSON.parse(init.body);
    const task = input[1].content[0].text;
    if (step === 0 && actions.length) return response(actions.map(k => tool(p,arm,k)));
    assert.equal(step,Number(actions.length > 0));
    const outputs = input.filter(x => x.type==='function_call_output');
    assert.equal(outputs.length,actions.length);
    const texts = outputs.map((o,i) => {
      const call = input[2+i], item = tool(p,arm,actions[i]);
      assert.equal(o.call_id,call.call_id);
      assert.equal(call.name,item.name);
      assert.deepEqual(JSON.parse(call.arguments),item.arguments);
      return o.output;
    });
    return response([{name:'write',arguments:{path:'report.csv',content:solve(task,texts)}}]);
  }
});
if (outcome !== 'complete') process.exitCode = 17;
