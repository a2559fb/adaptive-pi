import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { arms, denied, permit, reduce } from './i11-input.mjs';
import { cases, marker, secret } from './i11-samples.mjs';

const data = JSON.parse(readFileSync(new URL('../data/v1.10/i11.json', import.meta.url)));
const at = (name, router, arm) => data.profiles[data.rows[cases.indexOf(name)][router][arm]];
const all = (router, arm) => cases.map(name => at(name, router, arm));
const exact = p => p.target && p.state && p.args;
const sum = (list, field) => list.reduce((n, p) => n + Number(p[field]), 0);
function fixture() {
  const scope = { leaf: 'a', session: 's', recipient: 'local-classifier', generation: 1 };
  const messages = [{ role: 'user', content: 'input' }];
  const f = { messages, scope, grants: ['e'], origins: [{ entry: 'e', role: 'user', index: 0 }] };
  const live = { scope: { ...scope }, grants: new Set(f.grants) };
  const auth = permit(f, live);
  return { f, live, auth };
}

test('registered designs bind the installed examples and keep only sanitized profiles', () => {
  assert.deepEqual(data.rows.map(r => r.name), cases);
  assert.equal(cases.length * arms.length * 2, 416);
  assert.ok(data.verified_files && !data.production_change && data.model_requests === 0);
  for (const [name, hash] of Object.entries(data.hashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + name, import.meta.url))).digest('hex'), hash);
  }
  for (const word of [marker, ...Object.values(secret), 'ordinary.txt']) assert.ok(!JSON.stringify(data).includes(word));
});
test('empty before resolution loses sticky targets; empty afterward preserves all sticky decisions', () => {
  assert.equal(all('T', 'Z').filter(exact).length, 18);
  assert.ok(all('T', 'M').every(exact));
  assert.ok(all('T', 'Q').every(p => exact(p) && !p.opened && !p.text && !p.error));
  assert.equal(at('retry', 'T', 'Z').error, true);
  assert.equal(at('retryedit', 'T', 'M').level, 'medium');
});
test('target equality alone misses four changed classifier inputs with the empty user boundary', () => {
  const e = all('J', 'E');
  assert.equal(e.filter(p => p.target).length, 17);
  assert.equal(e.filter(exact).length, 13);
  assert.equal(at('warm', 'J', 'Z').classifier, 1);
  assert.equal(at('warm', 'J', 'Q').classifier, 0);
});
test('a later user, custom or command resets the converted turn, unlike a later read result', () => {
  for (const name of ['reset', 'overlay', 'shell']) {
    assert.equal(at(name, 'J', 'A').model, 'L');
    assert.equal(at(name, 'J', 'Q').model, 'T');
  }
  for (const name of ['edit', 'mixed', 'retryedit', 'write']) assert.equal(at(name, 'J', 'Q').model, 'L');
  assert.equal(at('failure', 'J', 'Q').model, 'T');
});
test('lazy vs eager differ in access, not the classifier input or returned state', () => {
  assert.ok(all('J', 'U').every(exact));
  assert.ok(all('J', 'Q').every(p => exact(p) && !p.history && !p.tool && !p.error));
  assert.deepEqual(['U', 'Q', 'G'].map(a => sum(all('J', a), 'text')), [26, 13, 8]);
  assert.deepEqual(['U', 'Q', 'G'].map(a => sum(all('J', a), 'units')), [16521, 16363, 16085]);
  assert.equal(at('late', 'J', 'Q').units, 16000);
  assert.equal(at('late', 'J', 'Q').model, 'T');
});
test('origin checks reject exactly five otherwise generated prompts; refusal is not fidelity', () => {
  const blocked = cases.filter(name => at(name, 'J', 'G').blocked);
  assert.deepEqual(blocked, ['samecustom', 'bash', 'compact', 'branch', 'denied']);
  for (const name of blocked) {
    assert.ok(at(name, 'J', 'Q').forbidden);
    const g = at(name, 'J', 'G');
    assert.ok(!g.classifier && !g.text && !g.model && !exact(g));
  }
  assert.ok(exact(at('sameuser', 'J', 'G')));
  assert.equal(at('excluded', 'J', 'G').forbidden, false);
});
test('reading role and tool flags does not demand a message body', () => {
  let reads = 0;
  const messages = [{ role: 'user', get content() { reads++; return 'payload'; } },
    { role: 'toolResult', toolName: 'write', isError: false, get content() { throw new Error('not available'); } }];
  const log = {};
  const view = reduce({ messages, failed: { message: { errorMessage: 'private' } } }, 'Q', undefined, log);
  assert.equal(log.opened, false);
  assert.deepEqual(view.messages.map(m => m.role), ['user', 'toolResult']);
  assert.deepEqual(Object.keys(view.messages[1]), ['role', 'toolName', 'isError']);
  assert.equal(view.failed.message, undefined);
  assert.equal(reads, 0);
  assert.equal(view.messages[0].content, 'payload');
});
test('G refuses wrong origin, position, generation, caller, mutation, cancellation or revoked state', () => {
  for (const corrupt of [({ f }) => { f.origins[0].role = 'custom'; }, ({ f }) => { f.origins[0].index++; },
    ({ f }) => { f.messages[0] = { ...f.messages[0] }; }, ({ f }) => { f.messages[0].content = 'different'; },
    ({ live }) => { live.cancelled = true; }, ({ live }) => live.grants.clear(),
    ...['leaf', 'session', 'generation', 'recipient'].map(k => ({ live }) => { live.scope[k] = null; })]) {
    const env = fixture();
    const log = {};
    const request = reduce({ messages: env.f.messages }, 'G', env.auth, log);
    corrupt(env);
    assert.throws(() => request.messages[0].content, e => e === denied);
    assert.equal(log.text, undefined);
  }
  assert.throws(() => reduce({ messages: [], state: { phase: 'other' } }, 'G', () => {}, {}), e => e === denied);
});
test('an earlier successful text check is not a reusable classification grant', () => {
  const { f, live, auth } = fixture();
  const view = reduce({ messages: f.messages }, 'G', auth, {});
  assert.equal(view.messages[0].content, 'input');
  live.grants.clear();
  assert.throws(() => auth(f.messages, 0), e => e === denied);
  assert.throws(() => view.messages[0].content, e => e === denied);
});

const delivery = JSON.parse(readFileSync(new URL('../data/v1.10/i11-controls.json', import.meta.url)));
const mode = k => delivery.rows.filter(r => r.mode === k && r.authorized);
test('observer order and original user survive every real first turn', () => {
  assert.equal(delivery.rows.length, 20);
  for (const r of delivery.rows) {
    assert.deepEqual(r.order, ['route', 'context', 'inspect']);
    assert.equal(r.userPresent, true);
  }
  assert.ok(delivery.verified_files && !delivery.production_change && !delivery.model_requests && !delivery.provider_calls);
  for (const [path, hex] of Object.entries(delivery.hashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + path, import.meta.url))).digest('hex'), hex);
  }
});
test('no memory permission: no marker appears on either side of routing or in the proposed classifier input', () => {
  const withheld = delivery.rows.filter(r => !r.authorized);
  assert.equal(withheld.length, 10);
  for (const r of withheld) {
    assert.ok(r.original && !r.changed && !r.gated);
    assert.ok(!r.memorySystem && !r.memoryUser && !r.memoryProposal && !r.boundarySystem && !r.boundaryUser);
  }
});
test('optional system delivery occurs after routing, not as a second user message', () => {
  assert.equal(mode('S').length, 2);
  for (const r of mode('S')) assert.ok(r.original && !r.memorySystem && !r.memoryProposal && r.boundarySystem);
  for (const r of mode('D')) assert.ok(r.original && !r.memoryProposal && !r.boundarySystem && !r.boundaryUser);
});
test('both message recall paths replace the proposed input; counts can change a choice without a snippet', () => {
  const snippets = [...mode('M'), ...mode('R')];
  assert.equal(snippets.length, 4);
  for (const r of snippets) assert.ok(r.memoryProposal && r.changed && !r.original && r.gated && r.origin === 'custom');
  assert.deepEqual(mode('C').map(r => r.changed), [true, false]);
  for (const r of mode('C')) assert.ok(!r.memoryProposal && !r.original && r.gated);
});
