// A closed file workspace and an optional fixed relational operation, not an SQL console.
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';

const raw = readFileSync(new URL('./k1-cases.json', import.meta.url));
enforce(digest(raw) === '18a68b93ad832767d33334da4946fec0245a5c02a717a8dab96bb9c39a13ca05');
const { cases, system, read, write, group } = JSON.parse(raw);
const source = 'entries.csv', saved = 'totals.csv', dest = 'report.csv';
export const schedule = cases.flatMap(({ engines, branches }, p) => [...engines].map(engine => ({ p, engine, branches })));
export const keys = p => cases[p].entries.split('\n')[0].split(',').slice(1,3);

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
export function execute(p, by, csv) {
  const f = cases[p];
  enforce(csv === f.entries && [0,1].includes(by));
  const [header, ...rows] = csv.split('\n').map(s => s.split(','));
  const db = new DatabaseSync(':memory:', { allowExtension: false });
  try {
    db.exec('CREATE TABLE entries(a TEXT, b TEXT, x INTEGER, y INTEGER) STRICT');
    const insert = db.prepare('INSERT INTO entries VALUES(?,?,?,?)');
    for (const [id, a, b, x, y] of rows) {
      enforce(Number(id) === f.batch);
      insert.run(a, b, Number(x), Number(y));
    }
    const key = by === 0 ? 'a' : 'b';
    const groups = db.prepare(`SELECT ${key} AS k, sum(x) AS sx, sum(y) AS sy FROM entries GROUP BY ${key} ORDER BY ${key}`).all();
    return [[header[0],header[1+by],...header.slice(3)],...groups.map(r => [f.batch,r.k,r.sx,r.sy])].map(r => r.join(',')).join('\n');
  } finally { db.close(); }
}

const string = (...values) => ({ type: 'string', enum: values });
function schema(name, description, properties) {
  return { name, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
}
export function toolsFor(p, engine) {
  enforce(['S','Q'].includes(engine));
  const tools = [schema('read', read, { path: string(source,saved) }),
    schema('write', write, { path: string(dest), content: { type: 'string' } })];
  if (engine === 'Q') tools.push(schema('group', group, { by: string(...keys(p)) }));
  return tools;
}
function tool(p, engine, code) {
  if (code === 'E' || code === 'T') return { name: 'read', arguments: { path: code === 'E' ? source : saved } };
  enforce(engine === 'Q' && ['A','B'].includes(code));
  return { name: 'group', arguments: { by: keys(p)[code === 'A' ? 0 : 1] } };
}

export function decide({ p, engine }, assistant) {
  if (assistant.stopReason === 'length') return { outcome: 'length', batch: [] };
  const calls = assistant.content.filter(b => b.type === 'toolCall');
  if (assistant.stopReason === 'stop') {
    enforce(calls.length === 0);
    return { outcome: 'noWrite', batch: [] };
  }
  enforce(assistant.stopReason === 'toolUse' && calls.length > 0 && calls.length <= 3 &&
    calls.every(b => typeof b.id === 'string' && b.id.length > 0) && new Set(calls.map(b => b.id)).size === calls.length);
  const batch = [], submissions = [];
  for (const { name, arguments: args } of calls) {
    if (name === 'write') {
      enforce(args?.path === dest && typeof args.content === 'string' && same(args, { path: dest, content: args.content }));
      submissions.push(args.content);
    } else {
      const code = [...(engine === 'Q' ? 'ETAB' : 'ET')].find(c => same({ name, arguments: args }, tool(p,engine,c)));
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

// One immutable source per project/engine. Only opaque, scoped receipts travel from
// the prefix to a child. Never copy a sibling's file, calculations or assistant text.
export function project(root, { p, engine }) {
  const f = cases[p], tools = toolsFor(p,engine), receipts = new WeakMap();
  const shared = join(root, `${p}-${engine}-P`);
  let prefix;
  return function open(owner, allowed) {
    const { arm } = owner;
    enforce(Object.isFrozen(owner) && owner.p === p && owner.engine === engine && ['P','N','R'].includes(arm));
    const dir = join(root, `${p}-${engine}-${arm}`);
    const permit = () => enforce(allowed(owner) && realpathSync(root) === root);
    permit();
    mkdirSync(dir, { mode: 0o700 });
    const valid = () => { permit(); enforce(realpathSync(dir) === dir); };
    const current = () => { valid(); return inspect(shared,source,f.entries); };
    if (arm === 'P') {
      enforce(!prefix);
      prefix = owner;
      writeFileSync(join(dir,source), f.entries, { flag:'wx', mode:0o600 });
    } else {
      enforce(prefix);
      writeFileSync(join(dir,saved), f[arm], { flag:'wx', mode:0o600 });
    }
    current();
    const entries = createReadTool(shared), totals = createReadTool(dir), writer = createWriteTool(dir);
    const text = code => {
      if (code !== 'T') return current();
      valid();
      enforce(arm !== 'P');
      return inspect(dir,saved,f[arm]);
    };
    async function perform(code, step, index, signal, emit) {
      valid();
      const spec = tool(p,engine,code);
      enforce(!signal.aborted && (code !== 'T' || arm !== 'P'));
      let output, micros;
      if (spec.name === 'read') {
        const expected = text(code);
        const r = await (code === 'E' ? entries : totals).execute('fixture',spec.arguments,signal);
        enforce(r.content.length === 1 && r.content[0].type === 'text' && r.content[0].text === expected && expected === text(code));
        output = r.content[0].text;
      } else {
        emit('job', { step, index, code });
        const start = performance.now();
        output = execute(p, code === 'A' ? 0 : 1, current());
        micros = Math.ceil((performance.now()-start)*1000);
      }
      valid();
      enforce(!signal.aborted);
      emit('result', { step, index, code, bytes: Buffer.byteLength(output), hash: digest(output),
        ...(micros === undefined ? {} : { micros, rows:f.size }) });
      const receipt = Object.freeze({});
      receipts.set(receipt, { owner, code, step, index, output });
      return receipt;
    }
    function frame(prior, model) {
      current();
      enforce(model.id === target && model.api === 'openai-responses' && prior.length <= 3);
      const messages = [{ role:'user', timestamp:0, content:f.task }];
      const input = [{ role:'developer', content:system }, { role:'user', content:[{ type:'input_text', text:f.task }] }];
      let ordinal = 0;
      for (const [step, batch] of prior.entries()) {
        const calls = [], outputs = [];
        enforce(batch.length >= 1 && batch.length <= 3);
        for (const [index, token] of batch.entries()) {
          const r = receipts.get(token);
          enforce(r && r.step === step && r.index === index && (r.owner === owner || (r.owner === prefix && r.code !== 'T')));
          const item = tool(p,engine,r.code);
          if (item.name === 'read') enforce(text(r.code) === r.output);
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
      current();
      const file = arm === 'P' ? source : saved;
      text(arm === 'P' ? 'E' : 'T');
      enforce(same(readdirSync(dir),[file]) && parse(p,content).outcome === 'written');
      await writer.execute('fixture', { path:dest, content },signal);
      current();
      text(arm === 'P' ? 'E' : 'T');
      enforce(same(readdirSync(dir).sort(),[file,dest].sort()));
      return { content:inspect(dir,dest,content), bytes:Buffer.byteLength(content) };
    }
    return { perform, frame, submit };
  };
}
