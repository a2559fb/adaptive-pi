// Fixed one-writer fixtures, not a general purpose filesystem or AgentSession.
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';

const raw = readFileSync(new URL('./i18-cases.json', import.meta.url));
enforce(digest(raw) === '833ed69cf321d2cbb9839460728197957ba9fca112d238294b2da713d86eedc8');
const { cases, system, read, preview, write } = JSON.parse(raw);
const names = { F: 'files', H: 'history', O: 'outputs' };
const dest = 'rules.ini';
export const schedule = cases.flatMap(({ arms }, p) => [...arms].map(arm => ({ p, arm })));
export const codes = Object.fromEntries(Object.entries(names).map(([k, v]) => [v, k]));

export function parse(p, content) {
  const options = cases[p].options;
  if (typeof content !== 'string' || Buffer.byteLength(content) > 512 || /[^\t\n -~]/.test(content.replaceAll('\r\n', '\n'))) {
    return { outcome: 'characters' };
  }
  const [section, ...lines] = content.split('\n').map(v => v.trim()).filter(Boolean);
  if (section !== '[rules]') return { outcome: 'syntax' };
  const fields = new Map();
  for (const line of lines) {
    const parts = line.split('=').map(v => v.trim());
    if (parts.length !== 2) return { outcome: 'syntax' };
    const [key, value] = parts;
    if (!Object.hasOwn(options, key) || fields.has(key)) return { outcome: 'fields' };
    fields.set(key, value);
  }
  if (fields.size !== Object.keys(options).length) return { outcome: 'fields' };
  const choice = Object.entries(options).map(([k, v]) => v.indexOf(fields.get(k)));
  return choice.includes(-1) ? { outcome: 'value' } : { outcome: 'written', choice };
}

// Deterministic local reference app. Only the explicit preview action calls this at run time.
export function apply(p, choice, x) {
  const [a,b] = Object.values(cases[p].options).map((vs,j) => vs[choice[j]]);
  switch (p) {
    case 0: {
      const [y,m,d] = x.split('-');
      return (a === 'ymd' ? [y,m,d] : [d,m,y]).join(b === 'dot' ? '.' : '_');
    }
    case 1: return x.map(n => Math.ceil((n+Number(a))/Number(b)));
    case 2: {
      const mark = (b === 'star' ? '*' : '#').repeat(x.length-2);
      return a === 'head' ? x.slice(0,2)+mark : mark+x.slice(-2);
    }
    case 3: return Number(a)+x*Number(b);
    case 4: {
      const k = (a === 'left' ? 1 : -1)*Number(b);
      return x.slice(k)+x.slice(0,k);
    }
    case 5: return x.map(n => Number(a === 'above' ? n > Number(b) : n < Number(b)));
    case 6: {
      const [l,r] = a === 'round' ? '()' : '[]';
      return l+x.join(b === 'slash' ? '/' : '|')+r;
    }
    case 7: return [...x].filter((_,i) => i%Number(b) === 0).map((_,i) =>
      x[a === 'forward' ? i*Number(b) : x.length-1-i*Number(b)]).join('');
    default: return enforce(false);
  }
}

function example(f, value) {
  return f.id+' v'+f.version+': '+JSON.stringify(f.example)+' -> '+JSON.stringify(value);
}

export function decide(p, assistant) {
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
    if (name === 'read') {
      const sources = args?.sources;
      enforce(Array.isArray(sources) && sources.length >= 1 && sources.length <= 3 &&
        sources.every(s => typeof s === 'string' && Object.hasOwn(codes, s)) && same(args, { sources }));
      batch.push(sources.map(s => codes[s]).join(''));
    } else if (name === 'preview') {
      enforce(same(args, {}));
      batch.push('V');
    } else {
      enforce(name === 'write' && args?.path === dest && typeof args.content === 'string' && same(args, { path: dest, content: args.content }));
      submissions.push(args.content);
    }
  }
  if (!submissions.length) return { outcome: 'query', batch };
  if (submissions.length > 1) return { outcome: 'multiple', batch };
  const result = parse(p, submissions[0]);
  return { ...result, batch, ...(result.choice ? { content: submissions[0] } : {}) };
}

function tool(code) {
  if (code === 'V') return { name: 'preview', arguments: {} };
  enforce(typeof code === 'string' && /^[FHO]{1,3}$/.test(code));
  return { name: 'read', arguments: { sources: [...code].map(c => names[c]) } };
}

export function workspace(root, owner, allowed) {
  const { p, arm } = owner;
  enforce(Object.isFrozen(owner) && Number.isInteger(p) && cases[p] && ['N', 'R'].includes(arm));
  const f = cases[p], order = [...f.order].map(k => names[k]);
  const dir = join(root, `${p}-${arm}`);
  const permit = () => enforce(allowed(owner) && realpathSync(root) === root);
  permit();
  mkdirSync(dir, { mode: 0o700 });
  const reader = createReadTool(dir), writer = createWriteTool(dir);
  const opened = new Set();
  const valid = () => { permit(); enforce(realpathSync(dir) === dir && lstatSync(dir).isDirectory()); };
  const tools = [
    { name: 'read', description: read, parameters: { type: 'object', properties: { sources: { type: 'array',
      items: { type: 'string', enum: order }, minItems: 1, maxItems: 3 } }, required: ['sources'], additionalProperties: false } },
    { name: 'preview', description: preview, parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'write', description: write, parameters: { type: 'object', properties: { path: { type: 'string', enum: [dest] },
      content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } }
  ];
  function get(name) {
    valid();
    enforce(order.includes(name));
    if (name === 'files') return f.files;
    return name === f.source ? (arm === 'R' ? f.record : f.neutral) : f.other;
  }
  function checkFile(file, expected) {
    valid();
    const path = join(dir, file), stat = lstatSync(path);
    enforce(stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected) &&
      readFileSync(path, 'utf8') === expected);
  }
  async function materialize(batch, signal, emit) {
    const results = [];
    for (const [index,code] of batch.entries()) {
      valid();
      enforce(!signal.aborted);
      const item = tool(code);
      if (code === 'V') {
        emit('preview', { index });
        const output = example(f, apply(p, f.reference, f.example));
        valid();
        enforce(output === example(f, f.observed));
        results.push({ objects: 0, bytes: Buffer.byteLength(output), output });
        continue;
      }
      const sources = item.arguments.sources;
      const values = {};
      for (const name of order.filter(s => sources.includes(s))) {
        const value = get(name), path = name+'.txt';
        if (!opened.has(name)) {
          writeFileSync(join(dir, path), value, { flag: 'wx', mode: 0o600 });
          opened.add(name);
        }
        checkFile(path, value);
        const result = await reader.execute('fixture', { path }, signal);
        enforce(result.content.length === 1 && result.content[0].type === 'text' && result.content[0].text === get(name));
        values[name] = result.content[0].text;
      }
      const output = JSON.stringify(values);
      results.push({ objects: Object.keys(values).length, bytes: Buffer.byteLength(output), output });
    }
    valid();
    return results;
  }
  function frame(prior, model) {
    valid();
    enforce(model.id === target && model.api === 'openai-responses' && prior.length <= 3);
    const messages = [{ role: 'user', timestamp: 0, content: f.task }];
    const input = [{ role: 'developer', content: system }, { role: 'user', content: [{ type: 'input_text', text: f.task }] }];
    let ordinal = 0;
    for (const { batch, results } of prior) {
      const calls = [], outputs = [];
      enforce(batch.length === results.length && batch.length >= 1 && batch.length <= 3);
      for (const [j,code] of batch.entries()) {
        const item = tool(code);
        const output = results[j].output;
        if (code === 'V') {
          enforce(output === example(f, f.observed)); // never run a calculation while replaying
        } else {
          const selected = order.filter(s => item.arguments.sources.includes(s));
          const expected = Object.fromEntries(selected.map(s => [s, get(s)]));
          for (const s of selected) checkFile(s+'.txt', expected[s]);
          enforce(output === JSON.stringify(expected));
        }
        const id = 'call_'+item.name+'_'+(++ordinal);
        calls.push({ type: 'toolCall', id, ...item });
        outputs.push({ role: 'toolResult', toolCallId: id, toolName: item.name, isError: false, timestamp: 0,
          content: [{ type: 'text', text: output }] });
      }
      messages.push({ role: 'assistant', provider: model.provider, model: target, api: model.api, stopReason: 'toolUse',
        timestamp: 0, usage: { totalTokens: 0 }, content: calls }, ...outputs);
      input.push(...calls.map(c => ({ type: 'function_call', call_id: c.id, name: c.name, status: 'completed',
        arguments: JSON.stringify(c.arguments) })), ...outputs.map(o => ({ type: 'function_call_output', call_id: o.toolCallId,
        output: o.content[0].text })));
    }
    return { ctx: structuredClone({ systemPrompt: system, messages, tools }), expected: { model: target, input,
      stream: true, store: false, max_output_tokens: 512, tools: tools.map(t => ({ type: 'function', ...t })),
      reasoning: { effort: 'low', summary: 'auto' }, include: ['reasoning.encrypted_content'] } };
  }
  async function submit(content, signal) {
    valid();
    enforce(parse(p, content).outcome === 'written');
    const before = [...opened].map(k => k+'.txt');
    enforce(same(readdirSync(dir).sort(), before.sort()));
    for (const name of opened) checkFile(name+'.txt', get(name));
    await writer.execute('fixture', { path: dest, content }, signal);
    checkFile(dest, content);
    enforce(same(readdirSync(dir).sort(), [...before, dest].sort()));
    for (const name of opened) checkFile(name+'.txt', get(name));
    return { content: readFileSync(join(dir, dest), 'utf8'), bytes: Buffer.byteLength(content) };
  }
  return { materialize, frame, submit };
}
