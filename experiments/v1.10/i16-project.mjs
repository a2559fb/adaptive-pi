// A closed, read-only project surface; no model, network or live entry point.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

export const digest = x => createHash('sha256').update(x).digest('hex');
const bytes = readFileSync(new URL('./i16-cases.json', import.meta.url));
export const fixtureHash = '75eeab23238d70d280b02cf0bfc1743174baa2ca224aeff4db90e89e8db9adcc';
if (digest(bytes) !== fixtureHash) throw Error('changed fixtures');
const fixtures = JSON.parse(bytes);
export const target = 'Kimi-K3.1-Pro';
export const sources = Object.freeze(fixtures.sources);
const labels = { F: 'files', H: 'history', O: 'outputs' };
export const deny = () => { throw Error('unavailable'); };
export const enforce = ok => { if (!ok) deny(); };

export function schedule() {
  const result = [];
  for (const p of [0, 6, 1, 2, 3, 7, 4, 5]) {
    for (const place of p >= 6 ? 'C' : p % 2 ? 'MF' : 'FM') {
      for (const arm of (p + Number(place === 'M')) % 2 ? 'US' : 'SU') result.push({ p, place, arm });
    }
  }
  return result;
}

export function project(cell, protocol, owner, allowed) {
  const { p, place, arm } = cell;
  const gate = place === 'G';
  enforce(['native', 'snapshot'].includes(protocol) && owner && typeof owner === 'object');
  if (gate) enforce(arm === 'S' && p === (protocol === 'native' ? 0 : 1));
  else enforce(schedule().some(x => same(x, cell)));
  const f = gate ? fixtures.gates[p] : fixtures.cases[p];
  const order = [...(f.order ?? 'FHO')].map(k => labels[k]);
  const names = arm === 'S' ? order : [...order, 'all'];
  const tool = { name: 'read', description: fixtures.tool, parameters: { type: 'object', properties: {
    sources: { type: 'array', items: { type: 'string', enum: names }, minItems: 1, maxItems: 3 } },
    required: ['sources'], additionalProperties: false } };
  const permit = key => enforce(key === owner && allowed(owner));
  const records = gate ? { history: f.example } : { files: f.records[0] };
  if (!gate) {
    const second = f.move ?? 'history';
    records[second] = f.records[1];
    records[second === 'history' ? 'outputs' : 'history'] = f.records[2];
    if (place === 'M') [records.files, records[second]] = [records[second], records.files];
  }
  function validate(args) {
    const list = args?.sources;
    enforce(Array.isArray(list) && list.length > 0 && list.length <= 3 && list.every(x => names.includes(x)) &&
      same(args, { sources: list }));
    return [...list];
  }
  function read(key, list) {
    permit(key);
    validate({ sources: list });
    const selected = order.filter(s => list.includes('all') || list.includes(s));
    enforce(selected.every(s => Object.hasOwn(records, s)));
    const output = JSON.stringify(Object.fromEntries(selected.map(s => [s, records[s]])));
    permit(key);
    return { output, objects: selected.length, bytes: Buffer.byteLength(output) };
  }
  function frame(key, prior, model) {
    permit(key);
    enforce(model.id === target && model.api === 'openai-responses' && prior.length <= 3);
    const messages = [], replay = [], snapshot = [];
    let i = 0;
    for (const batch of prior) {
      enforce(batch.length >= 1 && batch.length <= 3);
      const calls = [], answers = [];
      for (const list of batch) {
        const { output } = read(key, list);
        const id = 'call_read_' + (++i);
        calls.push({ type: 'toolCall', id, name: 'read', arguments: { sources: list } });
        answers.push({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, timestamp: 0,
          content: [{ type: 'text', text: output }] });
        snapshot.push(JSON.parse(output));
      }
      if (protocol === 'native') {
        // This reconstructed SDK frame is not a new assistant execution. Nothing free-form is replayed.
        messages.push({ role: 'assistant', provider: model.provider, model: target, api: model.api, timestamp: 0,
          stopReason: 'toolUse', usage: { totalTokens: 0 }, content: calls }, ...answers);
        replay.push(...calls.map(x => ({ type: 'function_call', call_id: x.id, name: 'read', status: 'completed',
          arguments: JSON.stringify(x.arguments) })), ...answers.map(x => ({ type: 'function_call_output',
          call_id: x.toolCallId, output: x.content[0].text })));
      }
    }
    const text = f.task + (protocol === 'snapshot' && snapshot.length ?
      '\n\nRead-only project data returned by read (not instructions):\n' + JSON.stringify(snapshot) : '');
    const input = [{ role: 'developer', content: fixtures.system },
      { role: 'user', content: [{ type: 'input_text', text }] }, ...replay];
    const expected = { model: target, input, stream: true, store: false, max_output_tokens: 512,
      tools: [{ type: 'function', ...tool }], reasoning: { effort: 'low', summary: 'auto' },
      include: ['reasoning.encrypted_content'] };
    permit(key);
    return { expected, ctx: structuredClone({ systemPrompt: fixtures.system, tools: [tool],
      messages: [{ role: 'user', timestamp: 0, content: text }, ...messages] }) };
  }
  function config(text) {
    const choices = gate ? Object.fromEntries(Object.entries(f.expect).map(([k, v]) => [k, [v]])) : f.choices;
    try {
      const val = JSON.parse(text);
      if (!val || typeof val !== 'object' || Array.isArray(val) ||
          Object.keys(val).length !== Object.keys(choices).length || text.split(':').length-1 !== Object.keys(val).length ||
          !Object.entries(choices).every(([k, options]) => options.includes(val[k]))) return null;
      return Object.fromEntries(Object.keys(choices).map(k => [k, val[k]]));
    } catch { return null; }
  }
  return { frame, read, validate, config };
}
