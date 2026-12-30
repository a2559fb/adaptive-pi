import assert from 'node:assert/strict';
import { dirname, isAbsolute, resolve } from 'node:path';

const word = 'coralwheel';
const head = 'umberorbit';
const tail = 'ochercomet';
const user = `${head} ${'fixture line\n'.repeat(360)}${tail}`;
const idle = 'Continue the task.';
const parent = 'unchanged parent';
const changed = `${word} changed`;
const added = `${word} added`;
const note = `${'unrelated material\n'.repeat(72)}${word} note\nnext detail`;
export const trackedFiles = {
  'guide.txt': `intro\n${word} file\nnext detail\nend\n`, 'base.txt': `${parent}\n`,
};
const bytes = s => Buffer.byteLength(s);
const size = v => bytes(JSON.stringify(v));
const wordCount = text => text.split(word).length - 1;
const fullPatch = text => text.includes(`+${changed}`) && text.includes(`+${added}`);

// Fixed transport-neutral projection, not estimated provider tokens. Do not persist the prompt.
export function project({ system, tools, messages }, root) {
  // Pi embeds three absolute documentation paths. Preserve the initial 38-byte
  // checkout prefix length even if the replicator checks out elsewhere.
  const docsRoot = resolve(import.meta.dirname, '../..') + '/node_modules/';
  const clean = system.replaceAll(docsRoot, '<ENV0_repository_checkout_placeholder>/node_modules/')
    .replaceAll(root, '<ROOT>').replaceAll(/\d{4}-\d\d-\d\d/g, '<DATE>');
  const visible = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const prompt = messages.findLast(m => m.role === 'user').content;
  const input = typeof prompt === 'string' ? prompt : prompt.map(b => b.text).join('');
  const text = JSON.stringify(messages);
  const params = name => Object.keys(visible.find(t => t.name === name)?.parameters.properties ?? {});
  return {
    tools: visible.map(t => t.name),
    read_params: params('read'), memory_read_params: params('memory_read'),
    bytes: { system: bytes(clean), tools: size(visible), first: size({ system: clean, tools: visible, user: input }) },
    user_matches: input === idle, messages: messages.length,
    head: text.includes(head), tail: text.includes(tail), shared_word: text.includes(word),
    injected: [head, tail, word].some(w => clean.includes(w)),
  };
}

function* call(name, args = {}) {
  const result = yield { name, args };
  assert.ok(!result.error, `${name}: ${result.text.slice(0, 180)}`);
  return result.text;
}
function* json(name, args) { return JSON.parse(yield* call(name, args)); }
function* empty() {}
export function* childSteps() {
  yield* call('write', { path: 'base.txt', content: changed + '\n' });
  yield* call('write', { path: 'extra.txt', content: added + '\n' });
}
function* history() {
  const found = {};
  for (const [position, query] of [['head', head], ['tail', tail]]) {
    const { hits } = yield* json('memory_search', { query });
    assert.ok(hits.length <= 1);
    const item = { hits: hits.length };
    if (hits.length) {
      const { record } = yield* json('memory_read', { id: hits[0].id });
      assert.equal(record.id, hits[0].id);
      const body = record.content;
      Object.assign(item, { head: body.includes(head), tail: body.includes(tail), units: body.length,
        exact_prefix: user.startsWith(body.replace(/\.\.\.$/, '')), full: body === user });
    }
    found[position] = item;
  }
  return found;
}

function* seedWork() {
  const saved = yield* json('memory_write', { kind: 'semantic', content: note });
  const ids = (yield* json('list_models')).map(resource => resource.id);
  const { resources } = yield* json('get_resources');
  assert.deepEqual([...ids].sort(), ['envfixture/root', 'envfixture/worker']);
  assert.deepEqual(resources.map(r => r.id).sort(), [...ids].sort());
  const before = yield* json('wait_agents', { timeoutMs: 0 });
  const worker = ids.find(id => id.endsWith('/worker'));
  const start = yield* json('spawn_agent', { resourceId: worker, objective: 'Update the fixture.', workspace: 'isolated', tools: ['write'] });
  const [finished] = yield* json('wait_agents', { agentIds: [start.agentId] });
  assert.equal(finished.status, 'completed', `script worker ${finished.status}: ${finished.unresolvedIssues?.join(' ')}`);
  const view = yield* json('inspect_agent', { agentId: start.agentId });
  assert.equal(finished.resourceId, worker);
  assert.equal(view.resourceId, worker);
  const all = yield* json('wait_agents', { timeoutMs: 0 });
  assert.equal(finished.agentId, start.agentId);
  assert.deepEqual(view.artifacts, finished.artifacts);
  const patches = view.artifacts.filter(p => p.endsWith('.patch'));
  assert.equal(patches.length, 1);
  const [path] = patches;
  assert.ok(isAbsolute(path));
  const file = view.artifacts.find(p => p === 'base.txt');
  const extra = view.artifacts.find(p => p === 'extra.txt');
  assert.ok(file && extra);
  const baseText = yield* call('read', { path: file });
  const extraRead = yield { name: 'read', args: { path: extra } };
  if (extraRead.error) assert.match(extraRead.text, /ENOENT|not found|does not exist/i);
  const patch = yield* call('read', { path });
  return {
    refs: { id: saved.id, agentId: start.agentId, path, worker },
    current: {
      resource_ids: ids.length, resource_sets_equal: true, enumerated_before: before.length,
      accepted_returned_resource_id: start.resourceId === worker,
      accepted_returned_agent_id: view.agentId === start.agentId && view.status === 'completed',
      listed_completed_without_id: all.length === 1 && all[0].agentId === start.agentId,
      entries: view.artifacts.length, modified_name_opens_parent: baseText.trim() === parent,
      new_name_absent: extraRead.error, patch_contains_both_edits: fullPatch(patch),
    },
  };
}

function* resume({ id, agentId, path, worker }) {
  const { resources } = yield* json('get_resources');
  const resource = resources.find(r => r.id === worker);
  assert.ok(resource);
  const all = yield* json('wait_agents', { timeoutMs: 0 });
  const inspect = yield { name: 'inspect_agent', args: { agentId } };
  if (inspect.error) assert.match(inspect.text, /unknown agent|not found|no such agent/i);
  const direct = yield* call('read', { path });
  const known = yield* json('memory_read', { id });
  const evidence = yield* json('memory_search', { kinds: ['observation'], resourceId: resource.id });
  const candidates = evidence.hits.flatMap(h => h.evidenceRefs).filter(ref => ref.endsWith('.patch'));
  let viaObservation = false;
  if (candidates.length) {
    assert.equal(candidates.length, 1);
    const [ref] = candidates;
    assert.equal(ref, path);
    viaObservation = fullPatch(yield* call('read', { path: ref }));
  }
  return {
    listed_previous: all.some(v => v.agentId === agentId), inspect_previous: !inspect.error,
    known_patch_read: fullPatch(direct), known_memory_read: known.record.id === id && known.record.content === note,
    observation_patch_refs: candidates.length, patch_via_resource_filter: viaObservation,
  };
}

function* termOnly() {
  const tree = yield* call('bash', { command: `rg -nF --no-config ${word} .` });
  const { hits } = yield* json('memory_search', { query: word });
  const guide = tree.split('\n').find(line => line.includes(`${word} file`));
  const [, path, line] = guide.match(/^([^:]+):(\d+):/);
  const neighbor = yield* call('read', { path, offset: Number(line) + 1, limit: 1 });
  const notes = hits.filter(h => h.kind === 'semantic');
  assert.equal(notes.length, 1);
  assert.equal(hits.length, notes.length, 'unclassified term matches');
  const { record } = yield* json('memory_read', { id: notes[0].id });
  return {
    id: record.id,
    term: {
      workspace_matches: wordCount(tree), file_found: !!guide,
      workspace_found_patch: fullPatch(tree), workspace_found_note: tree.includes(`${word} note`),
      memory_hits: hits.length, memory_found_note: record.content === note,
      memory_found_file: hits.some(h => h.snippet.includes(`${word} file`)),
      memory_found_patch_ref: hits.some(h => h.evidenceRefs.some(r => r.endsWith('.patch'))),
      hit_contains_word: notes[0].snippet.includes(word), snippet_units: notes[0].snippet.length,
      direct_id_works: record.id === notes[0].id, body_units: record.content.length,
      file_adjacent_line: neighbor.split('\n')[0] === 'next detail',
      file_other_lines: neighbor.includes(`${word} file`) || neighbor.includes('intro') || neighbor.includes('\nend\n'),
      full_memory_contains_neighbor: record.content.endsWith('next detail'),
    },
  };
}

// This is a separate clue, not a shortcut available to the term-only run.
function* knownDirectory(path) {
  const dir = dirname(path);
  assert.ok(dir.startsWith(process.cwd() + '/') && dir.endsWith('/.adaptive-pi/artifacts'));
  assert.ok(!dir.includes("'"));
  const scoped = yield* call('bash', { command: `rg -nF --no-config ${word} '${dir}'` });
  return fullPatch(scoped);
}

export { call, json, empty, idleView, idle, fullPatch, word, note };

function historyView(result, reopened) {
  return { fresh_search: result, reopened_original: { head: reopened.head, tail: reopened.tail } };
}
function idleView(first) {
  assert.ok(first.user_matches && first.messages === 1);
  return { bytes: first.bytes, prior_content_present: first.head || first.tail || first.shared_word || first.injected };
}
export async function measure(run) {
  const h = await run('H', idle, empty());
  const p = await run('P', idle, empty());
  const first = await run('P', user, seedWork());
  const { refs, current } = first.result;
  const fresh = await run('P', idle, history());
  const lookup = await run('P', idle, termOnly());
  assert.equal(lookup.result.id, refs.id);
  const retry = await run('P', idle, resume(refs));
  const scoped = await run('P', idle, knownDirectory(refs.path));
  const reopened = await run('P', idle, empty(), first.file);
  const indexed = await run('J', user, empty());
  const jFresh = await run('J', idle, history());
  const jReopened = await run('J', idle, empty(), indexed.file);
  assert.equal(first.id, reopened.id);
  assert.equal(indexed.id, jReopened.id);
  assert.equal(new Set([h, p, first, fresh, lookup, retry, scoped, indexed, jFresh].map(r => r.id)).size, 9);
  for (const item of [first, fresh, lookup, retry, scoped, indexed, jFresh]) assert.deepEqual(item.first.tools, p.first.tools);
  for (const item of [fresh, lookup, retry, scoped, jFresh]) assert.ok(!idleView(item.first).prior_content_present);
  return {
    declared: { H: h.first.tools, P: p.first.tools, read: p.first.read_params, memory_read: p.first.memory_read_params },
    idle: { H: idleView(h.first), P: idleView(p.first), P_after: idleView(fresh.first) },
    historical_user: { original_units: user.length, P: historyView(fresh.result, reopened.first),
      J: historyView(jFresh.result, jReopened.first) },
    term: { ...lookup.result.term, patch_with_directory_clue: scoped.result },
    refs, current, fresh: retry.result,
  };
}
