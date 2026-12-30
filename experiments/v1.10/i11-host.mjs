// Internal only: one offline process, no provider initialization or child processes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { gzipSync } from 'node:zlib';

const root = process.cwd();
assert.equal(process.permission?.has('net'), false);
assert.equal(process.permission?.has('child'), false);
assert.equal(process.env.HOME, root);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.PI_OFFLINE, '1');
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const { createVirtualModel } = await import('../../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js');
const { cases, marker, names, provider, sample, secret } = await import('./i11-samples.mjs');
const { arms, denied, permit, reduce } = await import('./i11-input.mjs');

// Load only the pinned source or the unique registration code fence. Neither
// has runtime imports. Do not edit its conditions or substitute a new router.
async function registration(key) {
  const [path, hash] = key === 'J' ?
    ['examples/extensions/jev-router.ts', 'cf2c9ef4baf9233faa133e99255786b00518cb4977d068c811a11b3c96f0a2d6'] :
    ['docs/virtual-models.md', '5ab04dee3b3712b317522bb0784e28a3fef2e6b7fe1aeb1c1ca27778685a38f7'];
  const bytes = readFileSync(join(import.meta.dirname, '../../node_modules/@earendil-works/pi-coding-agent', path));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  let source = bytes.toString('utf8');
  if (key === 'T') {
    const fences = [...source.matchAll(/```typescript\n([\s\S]*?)```/g)].filter(m => m[1].includes('pi.registerVirtualModel('));
    assert.equal(fences.length, 1);
    source = fences[0][1];
  }
  const js = stripTypeScriptTypes(source, { mode: 'strip' });
  assert.ok(!/\bimport\b/.test(js));
  const { default: setup } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const registered = [];
  setup({ registerVirtualModel: definition => registered.push(definition) });
  assert.equal(registered.length, 1);
  return registered[0];
}
const catalog = Object.fromEntries(Object.entries(names).map(([code, id]) => [code, Object.freeze({
  api: 'local-only', provider: provider(code), id, reasoning: true, input: ['text'],
})]));
function find(provider, id) {
  const model = Object.values(catalog).find(m => m.provider === provider && m.id === id);
  assert.ok(model, 'unregistered physical label');
  return model;
}
function code(model) {
  const result = Object.keys(catalog).find(k => catalog[k] === model);
  assert.ok(result);
  return result;
}
const identity = item => item ? [code(item.model), item.thinkingLevel] : null;
const definitions = { J: await registration('J'), T: await registration('T') };

async function replay(fixture, key, arm) {
  const { reason, messages, stored, failed } = fixture;
  const def = definitions[key], selected = createVirtualModel(def);
  const initial = key === 'J' && reason !== 'direct' ? stored : undefined;
  const exposure = {}, classifications = [], access = {};
  const trace = { exposure, access, classifications };
  const live = { scope: { ...fixture.scope }, grants: new Set(fixture.grants), cancelled: false };
  const check = permit(fixture, live);
  const modelRegistry = {
    find,
    findOfType(...args) {
      assert.deepEqual(args, ['classifier', 'typesafe', 'jev-latest']);
      return fixture.name === 'absent' ? undefined : 'local-recorder';
    },
    // This is a local argument recorder, not a model or SDK classifier call.
    classify(tag, body, options) {
      assert.equal(tag, 'local-recorder');
      assert.equal(options.signal, undefined);
      if (arm === 'G') check(messages, messages.findLastIndex(m => m.role === 'user'));
      classifications.push(structuredClone(body));
      const complex = body.state.prompt.includes(marker) ? 0.75 : 0.25;
      return { stopReason: 'stop', answers: { complexity: { type: 'choice', probabilities: { complex } } } };
    },
  };
  const route = async request => {
    access.previous = identity(request.previous);
    access.failed = identity(request.failed);
    access.state = request.state;
    const view = reduce(request, arm, check, exposure);
    access.failureText = view.failed?.message?.errorMessage;
    const choice = await def.route(view, { modelRegistry });
    trace.choice = { model: code(choice.model), level: choice.thinkingLevel, state: choice.state };
    return choice;
  };
  // Exercise the SDK's exact previous/failed resolution, physical lookup and
  // level clamping. The receiver is deliberately not a live ModelRuntime.
  const receiver = {
    virtualModels: new Map([[def.provider, new Map([[def.id, { route }]])]]),
    getPhysicalModel: find,
    hasConfiguredAuth: p => Object.values(catalog).some(m => m.provider === p),
  };
  const input = arm === 'Z' ? [] : messages;
  try {
    const result = await ModelRuntime.prototype.resolveModel.call(receiver, selected, input,
      { reason, thinkingLevel: 'high', state: initial, failed });
    trace.decision = { model: code(result.model), level: result.thinkingLevel, update: result.state ?? null,
      effective: key === 'J' ? (reason === 'direct' ? stored : result.state ?? stored) ?? null : null };
  } catch (error) {
    if (arm !== 'G' || error !== denied) throw error;
    assert.equal(classifications.length, 0);
    assert.equal(exposure.text, undefined);
    trace.blocked = true;
  }
  const full = arm === 'F' || arm === 'Z';
  const provided = JSON.stringify(full ? input : [exposure.headers, exposure.text]);
  const origin = fixture.origins[messages.findLastIndex(m => m.role === 'user')];
  trace.metrics = { opened: exposure.opened, text: exposure.text !== undefined, units: exposure.text?.length ?? 0,
    history: provided.includes(secret.history), tool: provided.includes(secret.tool), error: access.failureText === secret.failure,
    classifier: classifications.length, forbidden: !!classifications[0]?.state.prompt && !fixture.grants.includes(origin.entry) };
  return trace;
}
function compare(base, outcome) {
  if (outcome.blocked) return { blocked: true, ...outcome.metrics };
  const { model, level, update, effective } = outcome.decision;
  const target = model === base.decision.model && level === base.decision.level;
  const state = same(update, base.decision.update) && same(effective, base.decision.effective);
  const args = same(outcome.classifications, base.classifications);
  return { model, level, target, state, args, ...outcome.metrics };
}

mkdirSync(join(root, 'checks'));
const rows = [];
let pair;
for (const [index, name] of cases.entries()) {
  const fixture = sample(root, index);
  if (name === 'sameuser') pair = fixture.messages;
  if (name === 'samecustom') assert.deepEqual(fixture.messages, pair);
  const { role: origin } = fixture.origins[fixture.messages.findLastIndex(m => m.role === 'user')];
  const row = { name, reason: fixture.reason, origin };
  const traces = {};
  for (const key of Object.keys(definitions)) {
    const profiles = {}, results = {};
    for (const arm of arms) {
      const result = await replay(fixture, key, arm);
      results[arm] = result;
      profiles[arm] = compare(results.F, result);
    }
    row[key] = profiles;
    traces[key] = results;
  }
  rows.push(row);
  writeFileSync(join(root, 'checks', index + '.json.gz'), gzipSync(JSON.stringify({ fixture, traces })), { flag: 'wx' });
}
console.log(JSON.stringify(rows));
