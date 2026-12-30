// This controller only sees an input, the active tool declarations, and
// text results. The fixed program is a reachability probe, not a model.
import assert from 'node:assert/strict';

function has(frame, name, field) {
  return frame.tools.some(tool => tool.name === name && tool.parameters.properties?.[field]?.type === 'string');
}
export function* program(path, first) {
  if (path === 'idle') return 'idle';
  const [phrase, query] = first.input.split(' | ');
  assert.ok(phrase && query);
  let frame = first;
  if (['ordinary', 'via'].includes(path)) {
    if (!has(frame, 'memory_search', 'query')) return 'no_memory';
    frame = yield { name: 'memory_search', args: { query } };
    if (path === 'ordinary') return 'ordinary';
  }
  if (!has(frame, 'history_search', 'query') && has(frame, 'tool_search', 'query')) {
    frame = yield { name: 'tool_search', args: { query: phrase } };
  }
  if (!has(frame, 'history_search', 'query')) return 'no_lookup';
  frame = yield { name: 'history_search', args: { query } };
  const locations = JSON.parse(frame.text).locations;
  if (!locations?.length) return 'no_locations';
  assert.ok(locations.length <= 2);
  for (const { ref } of locations) {
    if (!has(frame, 'history_read', 'ref')) return 'no_read';
    assert.ok(typeof ref === 'string' && ref.length);
    frame = yield { name: 'history_read', args: { ref } };
  }
  return 'opened';
}
