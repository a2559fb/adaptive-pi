// Synthetic tool calls. All rehearsal writes deliberately use the first options.
import { readFileSync } from 'node:fs';
import { target } from './i16-project.mjs';
import { response } from './i16-sim.mjs';
const { cases } = JSON.parse(readFileSync(new URL('./i18-cases.json', import.meta.url)));
const names = { F: 'files', H: 'history', O: 'outputs' };
export const scripts = { read: [['FHO']], local: [['V'], ['F']], together: [['F', 'V', 'HO']],
  repeat: [['HF'], ['V', 'V'], ['O']], direct: [] };

export function rehearsal(name, p, step) {
  if (!Object.hasOwn(scripts, name) && !['outside','parameters','mixed'].includes(name)) return response([['files']], name);
  const content = '[rules]\n'+Object.entries(cases[p].options).map(([k,v]) => k+'='+v[0]).join('\n')+'\n';
  const codes = name === 'mixed' ? ['W','V','F'] : name === 'parameters' ? ['V'] : scripts[name]?.[step] ?? ['W'];
  const items = codes.map((code,i) => {
    const tool = code === 'V' ? 'preview' : code === 'W' ? 'write' : 'read';
    const args = tool === 'read' ? { sources: [...code].map(k => names[k]) } : tool === 'write' ?
      { path: name === 'outside' ? 'other.ini' : 'rules.ini', content } : name === 'parameters' ? { other: true } : {};
    return { type: 'function_call', id: 'fc_'+i, call_id: 'local_'+i, name: tool, arguments: JSON.stringify(args) };
  });
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const events = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
  events.push({ type: 'response.completed', response: { status: 'completed', output: items, model: target, usage } });
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
