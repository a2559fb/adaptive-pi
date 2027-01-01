// Synthetic SDK responses, always using a deliberately incomplete one-row submission.
import { readFileSync } from 'node:fs';
import { target } from './i16-project.mjs';
import { response } from './i16-sim.mjs';
import { keys } from './k1-work.mjs';
const { cases } = JSON.parse(readFileSync(new URL('./k1-cases.json', import.meta.url)));
export const scripts = {
  idle: [], raw: ['E'], early: ['TEA'], late: ['A','ETB'], max: ['T','ABB','TEA']
};
export function rehearsal(name, { p, engine }, step) {
  if (!Object.hasOwn(scripts,name) && !['mixed','outside','parameters','disabled','exhaust'].includes(name)) {
    return response([['files']],name);
  }
  const query = name === 'mixed' ? 'WE' : name === 'outside' ? 'W' :
    ['parameters','disabled'].includes(name) ? 'A' : name === 'exhaust' ? 'E' : scripts[name][step] ?? 'W';
  const content = cases[p].header+'\nA,0\n';
  const codes = [...query].map(c => 'AB'.includes(c) && engine === 'S' && name !== 'disabled' ? 'E' : c);
  const items = codes.map((code,i) => {
    const tool = code === 'W' ? 'write' : 'AB'.includes(code) ? 'group' : 'read';
    const args = tool === 'read' ? { path: code === 'E' ? 'entries.csv' : 'totals.csv' } :
      tool === 'write' ? { path: name === 'outside' ? 'other.csv' : 'report.csv', content } :
      { by: keys(p)[code === 'A' ? 0 : 1] };
    if (name === 'parameters') args.extra = true;
    return { type: 'function_call', id: 'fc_'+i, call_id: 'local_'+i, name: tool, arguments: JSON.stringify(args) };
  });
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const events = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
  events.push({ type: 'response.completed', response: { status: 'completed', output: items, model: target, usage } });
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
