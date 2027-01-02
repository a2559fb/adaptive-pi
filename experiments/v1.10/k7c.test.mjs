import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { solve } from './k7c-solve.mjs';
import { answer } from './k7-answer.mjs';
import { execute, parse } from './k7-work.mjs';

const load = file => JSON.parse(readFileSync(new URL(file,import.meta.url)));
const { cases } = load('./k7-cases.json');
const old = load('./k7-saved.json');
const spec = load('./k7c-cases.json');

test('the fixed witness computes all reports from the selected texts', () => {
  for (const [p, f] of cases.entries()) {
    for (const arm of ['P','F']) {
      const received = spec[arm][p].map(op => {
        if (op==='E1') return old[p].patch;
        const csv = op[1]==='2' ? old[p].csv : f.current.csv;
        if (op==='E2') return csv;
        return execute(p,Number(op[1]),'AB'.indexOf(op[0]),csv);
      });
      const result = parse(p,solve(f.task,received));
      assert.equal(result.outcome,'written');
      assert.deepEqual(result.values,answer(f));
      if (received.length===2) {
        assert.deepEqual(parse(p,solve(f.task,received.reverse())).values,result.values);
      }
    }
  }
});

test('a plausible but incomplete patch cannot silently satisfy the registered world', () => {
  const { patch } = old[4], f = cases[4];
  assert.throws(()=>solve(f.task,[patch.slice(0,-1)]));
  assert.throws(()=>solve(f.task,[patch.replace('--- /dev/null','--- a/may.csv')]));
  const lost = patch.replace(/\n\+[A-D],.*?\n/,'\n');
  assert.notDeepEqual(parse(4,solve(f.task,[lost])).values,answer(f));
  assert.throws(()=>solve(f.task,[]));
});

test('same two-axis aggregates cannot answer the individual weight question', () => {
  const f = cases[5], before = f.previous.csv;
  const after = before.replace(',95,',',96,').replace('A,J,44,','A,J,43,');
  const peak = text => parse(5,solve(f.task,[text])).values.J;
  assert.equal(peak(before),95);
  assert.equal(peak(after),96);
  for (const i of [0,1]) {
    const sums = text => {
      const rows = text.split('\n').slice(1).map(s=>s.split(','));
      return Object.entries(Object.groupBy(rows,r=>r[i])).map(([k,list])=>
        [k,...[2,3].map(c=>list.reduce((s,r)=>s+Number(r[c]),0))]);
    };
    assert.deepEqual(sums(before),sums(after));
  }
});

test('current replacement ignores the old version and direct limits are read from the task', () => {
  const f = cases[6];
  assert.notDeepEqual(parse(6,solve(f.task,[old[6].patch])).values,answer(f));
  const changed = cases[7].task.replace('43, 28','47, 28');
  assert.equal(parse(7,solve(changed,[])).values.J,47);
});
