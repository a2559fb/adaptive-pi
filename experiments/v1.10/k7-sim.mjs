// The in-memory responses exercise the codec, not the business acceptance criteria.
import { readFileSync } from 'node:fs';
import { target } from './i16-project.mjs';
import { response } from './i16-sim.mjs';
import { keys, tool } from './k7-work.mjs';
const { cases } = JSON.parse(readFileSync(new URL('./k7-cases.json',import.meta.url)));
export const scripts = {
  idle: [], patch: ['E1'], current: ['E0'], compute: ['G'], catalog: ['L','E1'],
  stat: ['I','G'], allRead: ['all'], allJobs: ['jobs'], repeat: ['G','G','G'], together: ['mix','G']
};

export function batch(script, p, arm) {
  const group = 'AB'[keys(p).indexOf(cases[p].header.split(',')[0])];
  const last = arm==='F' ? 2 : 0;
  if (script==='G') return [group+last];
  if (script==='I') return ['I'+last];
  if (script==='all') return arm==='F' ? ['E0','E1','E2'] : ['E0','E1'];
  if (script==='jobs') return arm==='F' ? ['A0','B0','A2','B2'] : ['A0','B0'];
  if (script==='mix') return ['E1',group+last];
  return [script];
}

export function rehearsal(name, {p,arm}, step) {
  const known = Object.hasOwn(scripts,name);
  if (!known && !['mixed','outside','parameters','exhaust','partial','abort'].includes(name)) {
    return response([['files']],name);
  }
  const query = known ? scripts[name][step] : name==='exhaust' ? 'L' : name==='parameters' ? 'G' :
    name==='mixed' ? 'mix' : name==='outside' || step ? null : 'G';
  const ops = query ? batch(query,p,arm).map(c=>tool(p,arm,c)) : [];
  if (!query || name==='mixed') ops.push({name:'write',arguments:{
    path:name==='outside'?'other.csv':'report.csv',content:cases[p].header+'\nA,0\n'}});
  if (name==='parameters') ops[0].arguments.extra = true;
  const items = ops.map(({name,arguments:args},i)=>({
    type:'function_call',id:'fc_'+i,call_id:'local_'+i,name,arguments:JSON.stringify(args)
  }));
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const events = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
  events.push({ type: 'response.completed', response: { status: 'completed', output: items, model: target, usage } });
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
