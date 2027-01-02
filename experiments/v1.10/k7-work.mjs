// A closed file workspace and an optional fixed relational operation, not an SQL console.
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';

const raw = readFileSync(new URL('./k7-cases.json', import.meta.url));
enforce(digest(raw) === '0aed2330317e042b12eaceb678b9da0bb010ecbb9b519779e7ca4bf080da99fa');
const { cases, system, read, stat, ls, write, group } = JSON.parse(raw);
const saved = readFileSync(new URL('./k7-saved.json', import.meta.url));
enforce(digest(saved) === '37eb17fde55f7a3ec328d312e475b2b0ece8c4988c1cac49ad9e6fc6a164d647');
const prior = JSON.parse(saved);
for (const [p, f] of cases.entries()) {
  const source = prior[p];
  enforce(f.previous.csv === source.csv && digest(source.patch) === source.witness.hash);
  f.files = [f.current, { name: source.name, csv: source.patch }, { name: f.previous.name, csv: source.csv }];
}
const dest = 'report.csv';
export const schedule = cases.flatMap(({ order }, p) => [...order].map(arm => ({ p,arm })));
export const keys = p => cases[p].files[0].csv.split('\n')[0].split(',').slice(0,2);

export function parse(p, content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > 512 || /[^\t\n -~]/.test(content.replaceAll('\r\n','\n'))) {
    return { outcome: 'characters' };
  }
  const [header, ...lines] = content.split('\n').map(v => v.trim()).filter(Boolean).map(s => s.split(',').map(k => k.trim()));
  if (!header || header.join(',') !== cases[p].header || !lines.length || lines.length > 8) return { outcome: 'format' };
  const values = {};
  for (const [key, value, ...rest] of lines) {
    if (rest.length || !/^[A-DJ-M]$/.test(key) || !/^\d{1,6}$/.test(value) || Object.hasOwn(values, key)) return { outcome: 'format' };
    values[key] = Number(value);
  }
  return { outcome: 'written', values };
}

// Only the caller of a group operation invokes this. Identifiers are never taken from tool text.
export function execute(p, index, by, csv) {
  const f = cases[p];
  enforce([0,2].includes(index) && csv === f.files[index].csv && [0,1].includes(by));
  const [header, ...rows] = csv.split('\n').map(s => s.split(','));
  const db = new DatabaseSync(':memory:', { allowExtension: false });
  try {
    db.exec('CREATE TABLE entries(a TEXT, b TEXT, x INTEGER, y INTEGER) STRICT');
    const insert = db.prepare('INSERT INTO entries VALUES(?,?,?,?)');
    for (const [a, b, x, y] of rows) {
      insert.run(a, b, Number(x), Number(y));
    }
    const key = by === 0 ? 'a' : 'b';
    const groups = db.prepare(`SELECT ${key} AS k, sum(x) AS sx, sum(y) AS sy FROM entries GROUP BY ${key} ORDER BY ${key}`).all();
    return [[header[by],...header.slice(2)],...groups.map(r => [r.k,r.sx,r.sy])].map(r => r.join(',')).join('\n');
  } finally { db.close(); }
}

const string = (...values) => ({ type: 'string', enum: values });
function schema(name, description, properties) {
  return { name, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
}
const visible = (p, arm) => {
  enforce(['P','F'].includes(arm));
  return cases[p].files.slice(0, arm === 'P' ? 2 : 3);
};
export const names = (p, arm) => visible(p,arm).map(f => f.name);
export function info(p, i) {
  const { name, csv } = cases[p].files[i];
  const bytes = Buffer.byteLength(csv);
  if (i===1) return name+': '+bytes+' bytes.';
  const [header,...rows] = csv.split('\n');
  return name+': '+rows.length+' data rows, '+bytes+' bytes; header: '+header+'.';
}
export const directory = (p,arm) => names(p,arm).map((_,i) => info(p,i)).join('\n');
export function toolsFor(p, arm) {
  const files = names(p,arm);

  return [
    schema('read', read, { path:string(...files) }),
    schema('stat', stat, { path:string(...files) }),
    schema('ls', ls, { path: string('.') }),
    schema('write', write, { path:string(dest), content:{type:'string'} }),
    schema('group', group, { path: string(...files.filter(f => f.endsWith('.csv'))), by:string(...keys(p)) })
  ];
}
export const codes = arm => ['L','E0','I0','E1','I1','A0','B0',...(arm==='F'?['E2','I2','A2','B2']:[])];
export function tool(p, arm, code) {
  enforce(codes(arm).includes(code));
  if (code==='L') return {name:'ls',arguments:{path:'.'}};
  const path = visible(p,arm)[Number(code[1])].name;
  if ('EI'.includes(code[0])) return {name:code[0]==='E'?'read':'stat',arguments:{path}};
  return {name:'group',arguments:{path,by:keys(p)[code[0]==='A'?0:1]}};
}

export function decide({ p,arm }, assistant) {
  if (assistant.stopReason === 'length') return { outcome: 'length', batch: [] };
  const calls = assistant.content.filter(b => b.type === 'toolCall');
  if (assistant.stopReason === 'stop') {
    enforce(calls.length === 0);
    return { outcome: 'noWrite', batch: [] };
  }
  enforce(assistant.stopReason === 'toolUse' && calls.length > 0 && calls.length <= 8 &&
    calls.every(b => typeof b.id === 'string' && b.id.length > 0) && new Set(calls.map(b => b.id)).size === calls.length);
  const batch = [], submissions = [];
  for (const { name, arguments: args } of calls) {
    if (name === 'write') {
      enforce(args?.path === dest && typeof args.content === 'string' && same(args, { path: dest, content: args.content }));
      submissions.push(args.content);
    } else {
      const code = codes(arm).find(c => same({ name, arguments: args }, tool(p,arm,c)));
      enforce(code);
      batch.push(code);
    }
  }
  if (!submissions.length) return { outcome: 'query', batch };
  if (submissions.length > 1) return { outcome: 'multiple', batch };
  const result = parse(p, submissions[0]);
  return { ...result, batch, ...(result.values ? { content: submissions[0] } : {}) };
}

function inspect(dir, file, expected) {
  const path = join(dir, file), stat = lstatSync(path);
  enforce(realpathSync(dir) === dir && stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected));
  const value = readFileSync(path, 'utf8');
  enforce(value === expected);
  return value;
}

// One writer. No cross-cell receipt sharing or re-execution on replay.
export function workspace(root, owner, allowed) {
  const { p,arm } = owner;
  const dir = join(root, p+'-'+arm);
  const permit = () => enforce(allowed(owner) && realpathSync(root) === root);
  enforce(Object.isFrozen(owner) && Number.isInteger(p) && cases[p]);
  permit();
  const f = { files:visible(p,arm), task:cases[p].task }, tools = toolsFor(p,arm), receipts = new WeakMap();
  mkdirSync(dir,{ mode:0o700 });
  const identity = f.files.map(({name,csv}) => {
    permit();
    const path = join(dir,name);
    writeFileSync(path,csv,{flag:'wx',mode:0o600});
    return lstatSync(path,{bigint:true});
  });
  // The entire directory belongs to one immutable, single-writer grant.
  const valid = (submitted=false) => {
    permit();
    const expected = names(p,arm);
    if (submitted) expected.push(dest);
    enforce(realpathSync(dir)===dir && same(readdirSync(dir).sort(),expected.sort()));
    for (const [i,{name}] of f.files.entries()) {
      const file = lstatSync(join(dir,name),{bigint:true});
      enforce(file.isFile() && file.nlink===1n &&
        ['ino','dev','size','ctimeNs','mtimeNs'].every(k => identity[i][k]===file[k]));
    }
  };
  const current = i => {
    valid();
    return inspect(dir,f.files[i].name,f.files[i].csv);
  };
  const reader = createReadTool(dir), writer = createWriteTool(dir);
  async function perform(code, step, index, signal, emit) {
    valid();
    const spec = tool(p,arm,code);
    const i = Number(code[1]);
    enforce(!signal.aborted);
    let output, micros;
    if (spec.name === 'ls') {
      output = directory(p,arm);
    } else if (spec.name === 'stat') {
      output = info(p,i);
    } else if (spec.name === 'read') {
      const expected = current(i);
      const r = await reader.execute('fixture',spec.arguments,signal);
      enforce(r.content.length===1 && r.content[0].type==='text' && r.content[0].text===expected && expected===current(i));
      output = r.content[0].text;
    } else {
      emit('job',{step,index,code});
      const start = performance.now();
      output = execute(p,i,code[0]==='A'?0:1,current(i));
      micros = Math.ceil((performance.now()-start)*1000);
    }
    valid();
    enforce(!signal.aborted);
    emit('result',{step,index,code,bytes:Buffer.byteLength(output),hash:digest(output),
      ...(micros===undefined?{}:{micros,rows:f.files[i].csv.split('\n').length-1})});
    const receipt = Object.freeze({});
    receipts.set(receipt,{owner,code,step,index,output});
    return receipt;
  }
  function frame(prior, model) {
    valid();
    enforce(model.id === target && model.api === 'openai-responses' && prior.length <= 3);
    const messages = [{ role:'user', timestamp:0, content:f.task }];
    const input = [{ role:'developer', content:system }, { role:'user', content:[{ type:'input_text', text:f.task }] }];
    let ordinal = 0;
    for (const [step, batch] of prior.entries()) {
      const calls = [], outputs = [];
      enforce(batch.length >= 1 && batch.length <= 8);
      for (const [index, token] of batch.entries()) {
        const r = receipts.get(token);
        enforce(r && r.step === step && r.index === index && (r.owner === owner));
        const item = tool(p,arm,r.code);
        if (item.name === 'read') enforce(current(Number(r.code[1])) === r.output);
        const id = 'call_'+item.name+'_'+(++ordinal);
        calls.push({ type:'toolCall', id, ...item });
        outputs.push({ role:'toolResult', toolCallId:id, toolName:item.name, isError:false, timestamp:0,
          content:[{ type:'text', text:r.output }] });
      }
      messages.push({ role:'assistant', provider:model.provider, model:target, api:model.api, stopReason:'toolUse',
        timestamp:0, usage:{ totalTokens:0 }, content:calls }, ...outputs);
      input.push(...calls.map(c => ({ type:'function_call', call_id:c.id, name:c.name, status:'completed', arguments:JSON.stringify(c.arguments) })),
        ...outputs.map(o => ({ type:'function_call_output', call_id:o.toolCallId, output:o.content[0].text })));
    }
    return { ctx: structuredClone({ systemPrompt:system, messages, tools }), expected: { model:target, input, stream:true,
      store:false, max_output_tokens:1536, tools:tools.map(t => ({ type:'function', ...t })),
      reasoning:{ effort:'low', summary:'auto' }, include:['reasoning.encrypted_content'] } };
  }
  async function submit(content, signal) {
    valid();
    enforce(parse(p,content).outcome === 'written' && !signal.aborted);
    await writer.execute('fixture', {path:dest,content},signal);
    valid(true);
    return {content:inspect(dir,dest,content),bytes:Buffer.byteLength(content)};
  }
  return {perform,frame,submit};
}
