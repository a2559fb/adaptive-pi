import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { apply, decide, parse, schedule } from './i18-work.mjs';
import { admission } from './i18-run.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./i18-cases.json', import.meta.url)));
const call = (name, args, id = 'i') => ({ type: 'toolCall', name, arguments: args, id });
const preview = call('preview', {});
const write = (content, id = 'w') => call('write', { path: 'rules.ini', content }, id);
const decide0 = (...calls) => decide(0, { stopReason: 'toolUse', content: calls });
const valid = '[rules]\njoin=dot\norder=dmy\n';

test('there is an independent identifying observation for each world', () => {
  for (const [p,f] of cases.entries()) {
    const seen = new Set(), winners = [];
    for (const i of [0,1]) for (const j of [0,1]) {
      const key = [i,j];
      seen.add(JSON.stringify(apply(p,key,f.example)));
      if (JSON.stringify(f.inputs.map(x => apply(p,key,x))) === JSON.stringify(f.test)) winners.push(key);
    }
    assert.equal(seen.size, 4);
    assert.deepEqual(winners, [f.reference]);
    assert.deepEqual(apply(p,f.reference,f.example), f.observed);
    const output = `${f.id} v${f.version}: ${JSON.stringify(f.example)} -> ${JSON.stringify(f.observed)}`;
    assert.equal(output === f.record, p < 6);
    assert.equal(Buffer.byteLength(f.record), Buffer.byteLength(f.neutral));
  }
});

test('the two controls are stale and unrelated, not demonstrations of the current version', () => {
  assert.equal(apply(6,[1,0],cases[6].example), '[AS|DE]');
  assert.equal(apply(6,cases[6].reference,cases[6].example), '(AS/DE)');
  assert.deepEqual(cases[7].inputs.map(s => [...s].filter((_,i) => i%3===0).join('')), cases[7].test);
  assert.equal(schedule.length, 16);
  assert.equal(schedule.filter(({arm},i) => !(i%2) && arm === 'R').length, 4);
});

test('a read, a duplicate computation and a requested but unexecuted sibling remain distinguishable', () => {
  const r = call('read', {sources:['history','outputs']},'r');
  assert.deepEqual(decide0(r,preview,call('preview',{},'k')), { outcome: 'query', batch: ['HO','V','V'] });
  assert.deepEqual(decide0(r,preview,write(valid)), { outcome: 'written', batch: ['HO','V'], choice: [1,0], content: valid });
  assert.deepEqual(decide0(write(valid),write(valid,'z')), { outcome: 'multiple', batch: [] });
});

test('only fixed preview inputs, enumerated reads and the approved file are available', () => {
  for (const c of [call('preview',{ input: 1 }), call('preview',null), call('read',{ sources:['preview'] }),
    call('read',{ sources:['all'] }),call('write',{ path:'./rules.ini', content:valid }), call('shell',{})]) {
    assert.throws(() => decide0(c));
  }
  assert.throws(() => decide0(preview,preview));
  for (const bad of [valid+';comment',valid+'extra=x',valid+'\0',valid+'x'.repeat(512),valid.replace('dot','d')]) {
    assert.equal(decide0(write(bad)).content, undefined);
  }
  assert.deepEqual(parse(0,valid), { outcome:'written', choice:[1,0] });
});

test('full worst-case reserve required before every physical transmission', () => {
  assert.equal(admission(63,1666880,570000,90000),true);
  for (const x of [[64,0,0,0],[1,1666881,0,0],[1,0,570001,0],[1,0,0,90001]]) assert.equal(admission(...x),false);
});
