// Synthetic SDK responses, always using a deliberately incomplete one-row submission.
import { readFileSync } from 'node:fs';
import { target } from './i16-project.mjs';
import { response } from './i16-sim.mjs';
import { keys } from './k2-work.mjs';
const { cases } = JSON.parse(readFileSync(new URL('./k2-cases.json', import.meta.url)));
export const scripts = {
  idle:[], raw:['E'], compute:['G'], catalog:['I','G'], together:['EG'], sequential:['E','G'],
  repeat:['I','GG','E'], last:['I','E','G']
};
export function rehearsal(name, { p }, step) {
  if (!Object.hasOwn(scripts,name) && !['mixed','outside','parameters','exhaust','partial','abort'].includes(name)) {
    return response([['files']],name);
  }
  const query = name === 'mixed' ? 'WEG' : name === 'outside' ? 'W' : name === 'parameters' ? 'G' :
    name === 'exhaust' ? 'I' : ['partial','abort'].includes(name) ? (step ? 'W' : 'G') : scripts[name][step] ?? 'W';
  const content = cases[p].header+'\nA,0\n';
  const items = [...query].map((code,i) => {
    const tool = { W:'write', G:'group', I:'stat', E:'read' }[code];
    const args = tool === 'write' ? { path:name==='outside'?'other.csv':'report.csv',content } :
      tool === 'group' ? { by:keys(p)[cases[p].axis] } : { path:'entries.csv' };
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
