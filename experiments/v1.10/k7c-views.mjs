// Independent projection check, not an agent. The caller provides only frozen synthetic worlds.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { solve } from './k7c-solve.mjs';
import { answer } from './k7-answer.mjs';
import assert from 'node:assert/strict';

function group(text, axis) {
  const [labels,...data] = text.split('\n').map(row => row.split(','));
  const db = new DatabaseSync(':memory:', {allowExtension:false});
  try {
    db.exec('CREATE TABLE t (a TEXT,b TEXT,x INTEGER,y INTEGER) STRICT');
    const insert = db.prepare('INSERT INTO t VALUES(?,?,?,?)');
    for (const [a,b,x,y] of data) insert.run(a,b,Number(x),Number(y));
    const key = axis ? 'b' : 'a';
    const sums = db.prepare(`SELECT ${key} k,sum(x) x,sum(y) y FROM t GROUP BY ${key} ORDER BY 1`).all();
    return [[labels[axis],...labels.slice(2)].join(','),...sums.map(s=>[s.k,s.x,s.y].join(','))].join('\n');
  } finally { db.close(); }
}

function project(f, patch, arm, plan) {
  const lines = [], out = {};
  const patchFile = { name:f.previous.name.replace('.csv','.patch'),csv:patch };
  const files = arm === 'P' ? [f.current,patchFile] : [f.current,patchFile,f.previous];
  for (const [i,{name,csv}] of files.entries()) {
    out['E'+i] = csv;
    const bytes = Buffer.byteLength(csv);
    const [header,...rows] = csv.split('\n');
    const desc = name+': '+(i===1 ? bytes+' bytes.' :
      rows.length+' data rows, '+bytes+' bytes; header: '+header+'.');
    lines.push(desc);
    out['I'+i] = desc;
    if (i!==1) {
      out['A'+i] = group(csv,0);
      out['B'+i] = group(csv,1);
    }
  }
  out.L = lines.join('\n');
  return {out, content:solve(f.task,plan.map(k=>out[k]))};
}

if (import.meta.main) {
  assert.ok(process.permission?.has('net')===false && !process.permission.has('child'));
  const {worlds, plans} = JSON.parse(readFileSync(0, 'utf8'));
  for (const {p, f, patch} of worlds) {
    const arms = Object.fromEntries(['P','F'].map(a=>[a,project(f,patch,a,plans[a][p])]));
    console.log(JSON.stringify({arms,expected:answer(f)}));
  }
}
