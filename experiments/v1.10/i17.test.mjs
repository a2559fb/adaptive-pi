import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse, decide, schedule } from './i17-work.mjs';
import { admission } from './i17-run.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./i17-cases.json', import.meta.url)));
const valid = '[rules]\nstart=0\ndigits=5\n';
const call = (name, args, id = 'item') => ({ type: 'toolCall', name, arguments: args, id });
const submit = (content, id) => call('write', { path: 'rules.ini', content }, id);
const action = (...calls) => decide(0, { stopReason: 'toolUse', content: calls });

test('balanced order and equal-length observations, not 18 independent projects', () => {
  assert.equal(schedule.length, 6);
  assert.equal(new Set(schedule.map(x => x.branches)).size, 6);
  for (const f of cases) {
    assert.equal([...f.order].sort().join(''), 'FHO');
    assert.equal([...f.branches].sort().join(''), 'NXY');
    assert.equal(new Set(f.versions.map(s => Buffer.byteLength(s))).size, 1);
  }
});

test('archive examples are consistent with separate hidden executions', () => {
  const [carton, summit, terrace, chime] = cases;
  for (let i = 0; i < 2; ++i) {
    const rack = carton.versions[i+1].match(/R\d+/g);
    assert.equal('P'+rack[0].slice(1), carton.test[i][0]);
    assert.equal(Number(rack[0].slice(1))+1, Number(rack[1].slice(1)));
    const printed = [...summit.versions[i+1].matchAll(/(\d+):(\d+)/g)].map(m => [+m[1], +m[2]]);
    const sign = printed[0][1] < printed.at(-1)[1] ? 1 : -1;
    const compare = ([a, c], [b, d]) => sign*((c-d) || a-b);
    assert.deepEqual([...printed].sort(compare), printed);
    assert.deepEqual([[7,30],[1,55],[3,8],[9,30],[6,8]].sort(compare).map(x => x[0]), summit.test[i]);
    const front = terrace.versions[i+1].match(/\d/g).map(Number);
    assert.deepEqual(front, i ? [1,2,3] : [5,3,1]);
    assert.deepEqual(terrace.test[i], i ? Array.from({length:12}, (_, j) => j+1) :
      [0,1,2].flatMap(n => [10,7,4,1].map(k => k+n)));
    const times = chime.versions[i+1].match(/\d+/g).map(Number);
    assert.deepEqual(times, chime.test[i].slice(0, 4));
  }
});

test('only single-section approved artifacts can leave the response boundary', () => {
  for (const f of cases) {
    const [a,b] = Object.keys(f.options);
    for (const i of [0,1]) for (const j of [0,1]) {
      const x = `\r\n [rules] \r\n ${b} = ${f.options[b][j]}\t\n${a}=${f.options[a][i]}\n`;
      assert.deepEqual(parse(cases.indexOf(f), x), { outcome: 'written', choice: [i,j] });
    }
  }
  for (const [s, expected] of [[valid+'start=0', 'fields'], [valid+';note', 'syntax'], [valid+'\0', 'characters'],
    [valid+' '.repeat(513), 'characters'], [valid.replace('=5','=4'), 'value'], [valid.replace('start','toString'), 'fields'],
    ['```ini\n'+valid+'```', 'syntax'], ['[rules]\nstart=1', 'fields'], [valid+'\r', 'characters']]) {
    assert.deepEqual(action(submit(s)), { outcome: expected, siblings: 0 });
  }
});

test('simultaneous writes never commit; a sibling read cannot influence a submission', () => {
  assert.deepEqual(action(submit(valid), submit(valid, 'other')), { outcome: 'multiple', siblings: 0 });
  const accepted = action(call('read', { sources: ['history'] }, 'r'), submit(valid));
  assert.deepEqual(accepted, { outcome: 'written', choice: [1,0], content: valid, siblings: 1 });
  assert.equal(decide(0, { stopReason: 'length', content: [submit(valid)] }).outcome, 'length');
  assert.equal(decide(0, { stopReason: 'stop', content: [{ type: 'text', text: valid }] }).outcome, 'noWrite');
});

test('a malformed path, tool or mixed authorization rejects the whole batch', () => {
  for (const item of [call('read', { sources: ['files', 'extra'] }), call('read', { sources: [] }),
    call('write', { path: './rules.ini', content: valid }), call('write', { path: 'rules.ini', content: valid, extra: true }),
    call('other', {}), call('read', { sources: ['all'] }), call('read', { sources: ['__proto__'] })]) {
    assert.throws(() => action(submit(valid, 'ok'), item));
  }
  assert.throws(() => action(submit(valid), submit(valid)));
});

test('whole request reservation is required for both path and physical experiment', () => {
  assert.equal(admission(59, 1666880, 570000, 90000), true);
  for (const x of [[60,0,0,0],[1,1666881,0,0],[1,0,570001,0],[1,0,0,90001]]) assert.equal(admission(...x), false);
});
