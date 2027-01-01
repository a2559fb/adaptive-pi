// Fixed one-writer fixtures, not a general purpose filesystem or AgentSession.
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, enforce, target } from './i16-project.mjs';

const raw = readFileSync(new URL('./i17-cases.json', import.meta.url));
enforce(digest(raw) === 'da7b4ccb778c6f30f8dbaa4bc3bb3aa7b25a5a876d7aaa3696572319c8225741');
const { cases, system, read, write } = JSON.parse(raw);
const names = { F: 'files', H: 'history', O: 'outputs' };
const dest = 'rules.ini';
export const schedule = cases.map(({ source, branches }, p) => ({ p, source, branches }));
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

export function decide(p, assistant) {
  if (assistant.stopReason === 'length') return { outcome: 'length' };
  const calls = assistant.content.filter(b => b.type === 'toolCall');
  if (assistant.stopReason === 'stop') {
    enforce(calls.length === 0);
    return { outcome: 'noWrite' };
  }
  enforce(assistant.stopReason === 'toolUse' && calls.length > 0 && calls.length <= 3 &&
    calls.every(b => typeof b.id === 'string' && b.id.length > 0) && new Set(calls.map(b => b.id)).size === calls.length);
  const batch = [], submissions = [];
  for (const { name, arguments: args } of calls) {
    if (name === 'read') {
      const sources = args?.sources;
      enforce(Array.isArray(sources) && sources.length >= 1 && sources.length <= 3 &&
        sources.every(s => typeof s === 'string' && Object.hasOwn(codes, s)) && same(args, { sources }));
      batch.push(sources.slice());
    } else {
      enforce(name === 'write' && args?.path === dest && typeof args.content === 'string' && same(args, { path: dest, content: args.content }));
      submissions.push(args.content);
    }
  }
  if (!submissions.length) return { outcome: 'read', batch };
  if (submissions.length > 1) return { outcome: 'multiple', siblings: batch.length };
  const result = parse(p, submissions[0]);
  return { ...result, siblings: batch.length, ...(result.choice ? { content: submissions[0] } : {}) };
}

export function workspace(root, owner, allowed) {
  const { p, arm } = owner;
  enforce(Object.isFrozen(owner) && Number.isInteger(p) && cases[p] && ['P', 'N', 'X', 'Y'].includes(arm));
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
    { name: 'write', description: write, parameters: { type: 'object', properties: { path: { type: 'string', enum: [dest] },
      content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } }
  ];
  function get(name) {
    valid();
    enforce(order.includes(name) && (arm !== 'P' || f.source !== name));
    if (name === 'files') return f.files;
    return name === f.source ? f.versions['NXY'.indexOf(arm)] : f.other;
  }
  function checkFile(file, expected) {
    valid();
    const path = join(dir, file), stat = lstatSync(path);
    enforce(stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected) &&
      readFileSync(path, 'utf8') === expected);
  }
  async function materialize(batch, signal) {
    const results = [];
    for (const sources of batch) {
      enforce(sources.length > 0 && sources.length <= 3 && sources.every(s => order.includes(s)));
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
      for (const [j, sources] of batch.entries()) {
        enforce(sources.length >= 1 && sources.length <= 3 && sources.every(s => order.includes(s)));
        const selected = order.filter(s => sources.includes(s));
        const expected = Object.fromEntries(selected.map(s => [s, get(s)]));
        for (const s of selected) checkFile(s+'.txt', expected[s]);
        const output = results[j].output;
        enforce(output === JSON.stringify(expected));
        const id = 'call_read_'+(++ordinal);
        calls.push({ type: 'toolCall', id, name: 'read', arguments: { sources } });
        outputs.push({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, timestamp: 0,
          content: [{ type: 'text', text: output }] });
      }
      messages.push({ role: 'assistant', provider: model.provider, model: target, api: model.api, stopReason: 'toolUse',
        timestamp: 0, usage: { totalTokens: 0 }, content: calls }, ...outputs);
      input.push(...calls.map(c => ({ type: 'function_call', call_id: c.id, name: 'read', status: 'completed',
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
