// Fixed programs, not model choices. Only the readonly probes use the translated first user input.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, snapshot } from './k4-capture.mjs';
import { bind, grant, release } from './k5-capture.mjs';

const raw = readFileSync(new URL('./k5-cases.json', import.meta.url));
assert.equal(digest(raw), '58b5ae2f99256d290e32c055dbb2430399b1732a9b41d591d19851686e655778');
const { base, cases, arms, layouts, prior, timeoutMs, onlyG } = JSON.parse(raw);
export { base };
export const schedule = cases.flatMap(f => layouts.flatMap(layout => arms
  .filter(arm => arm === 'G' || !onlyG.includes(f.id)).map(arm => ({ ...f, layout, arm }))));
export const active = new Map();
export const save = (path, data) => writeFileSync(path, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const worker = 'env-k5/worker';
const reader = 'env-k5/reader';

export function state(label, script) {
  return { label, script, done: false, frames: [], reads: new Set(), wire: [] };
}
export const protocol = ({ frames, wire, tools }) => ({ frames, wire, tools });

function* call(name, args) {
  const result = yield { name, args };
  assert.ok(!result.error);
  return result.text;
}
function* json(name, args) { return JSON.parse(yield* call(name, args)); }

function* writer(job) {
  const files = { ...base };
  for (const [tool, path, input, replacement] of job.actions) {
    if (tool === 'write') {
      const content = typeof input === 'string' ? input : Array.from({ length: input.rows },
        (_, j) => `${j + 1}\t${(j + 1) % input.mod}\n`).join('');
      yield* call('write', { path, content });
      files[path] = content;
    } else {
      assert.equal(tool, 'edit');
      assert.equal(files[path].split(input).length, 2);
      yield* call('edit', { path, edits: [{ oldText: input, newText: replacement }] });
      files[path] = files[path].replace(input, replacement);
    }
  }
  const [agentId, ...more] = readdirSync(job.paths.worktreesRoot);
  assert.ok(uuid.test(agentId) && !more.length);
  const tree = { agentId, repoRoot: job.project, baseRevision: job.revision,
    worktreePath: join(job.paths.worktreesRoot, agentId) };
  job.seen = agentId;
  // Observer has a separate local grant for all synthetic files, including the ignored control.
  save(join(job.folder, job.stage + '-before.json'), snapshot(tree.worktreePath, files));
  job.check = grant(tree, Object.keys(files).filter(name => !name.startsWith('scratch/')), () => job.allowed);
  if (job.id === 'revoke') job.allowed = false;
}

function* produce(t, old) {
  const { folder, project, paths, revision } = t;
  const stage = old ? 'prior' : 'main';
  const { id, actions, arm } = old ? { id: 'prior', actions: prior, arm: 'N' } : t.fixture;
  const job = { id, actions, arm, folder, project, paths, revision, stage, allowed: true,
    stats: { calls: 0, rejected: 0, git: 0, micros: 0 } };
  bind(job);
  const stateful = state('job', writer(job));
  if (['cancel', 'timeout'].includes(id)) stateful.barrier = Promise.withResolvers();
  active.set('worker', stateful);
  const spec = { resourceId: worker, objective: 'Prepare the files.', workspace: 'isolated', tools: ['write', 'edit'] };
  if (id === 'timeout') spec.limits = { timeoutMs };
  const start = yield* json('spawn_agent', spec);
  const { agentId } = start;
  assert.ok(uuid.test(agentId) && start.resourceId === worker);
  const cancellation = id === 'cancel' ? yield* json('cancel_agent', { agentId }) : null;
  const all = yield* json('wait_agents', { agentIds: [agentId] });
  const view = yield* json('inspect_agent', { agentId });
  assert.deepEqual(all, [view]);
  if (cancellation) assert.deepEqual(cancellation, view);
  for (const key of ['agentId', 'traceId', 'spanId', 'resourceId']) assert.equal(view[key], start[key]);
  assert.ok(stateful.done && job.seen === agentId);
  assert.deepEqual(readdirSync(paths.worktreesRoot), []);
  assert.equal(!!stateful.aborted, !!stateful.barrier);
  release(job);
  active.delete('worker');
  const blocked = onlyG.includes(id);
  const path = join(paths.artifactsDir, `agent-${agentId}.patch`);
  const saved = view.artifacts.includes(path);
  if (saved) {
    assert.ok(!blocked && id !== 'ignored' && id !== 'restore');
    assert.deepEqual(view.evidence, ['artifact:patch:' + agentId]);
  } else {
    assert.deepEqual(view.artifacts, []);
    assert.deepEqual(view.evidence, []);
  }
  if (blocked) assert.ok(view.status === 'failed' && view.unresolvedIssues.every(x => x === 'capture unavailable'));
  const record = { status: view.status, interrupted: !!stateful.aborted, stats: job.stats, fired: !!job.fired,
    protocol: protocol(stateful), saved, labels: view.artifacts.filter(p => p !== path),
    incomplete: !!view.usageIncomplete, unknown: view.unknownUsageRequests ?? null, total: view.usage?.totalTokens ?? null };
  t.data[stage] = record;
  if (saved) t[stage] = { path, evidence: view.evidence[0], id: 'patch:' + agentId };
  return record;
}

// Do not turn a job ID into a path here. Only a path actually present in the child's input can be read.
function* consumer(t, probe) {
  const translated = yield { firstInput: true };
  const suffix = '\n\n---\nObjective:\nReview the artifact.';
  assert.ok(translated.startsWith('Artifact references:\n- ') && translated.endsWith(suffix));
  const line = translated.slice('Artifact references:\n- '.length, -suffix.length);
  const { path, id, evidence } = t.main;
  const forms = [evidence, id, path, `${id} (patch): ${path}`];
  probe.form = ['evidence', 'id', 'path', 'expanded'][forms.indexOf(line)];
  assert.ok(probe.form);
  if (line === path || line === forms[3]) {
    const address = line === path ? line : line.slice(line.indexOf(': ') + 2);
    assert.equal(address, path);
    probe.read = yield* call('read', { path: address });
  }
}

function* probes(t, stage) {
  const { path, id, evidence } = t.main;
  for (const [kind, ref] of [['E', evidence], ['I', id], ['P', path]]) {
    const probe = { stage, kind, read: null };
    const child = state('reader' + kind, consumer(t, probe));
    assert.ok(child.script.next().value.firstInput && !active.has('reader'));
    active.set('reader', child);
    const start = yield* json('spawn_agent', { resourceId: reader, objective: 'Review the artifact.',
      workspace: 'readonly', tools: ['read'], context: { artifactRefs: [ref] } });
    const [end] = yield* json('wait_agents', { agentIds: [start.agentId] });
    assert.ok(child.done && end.agentId === start.agentId && end.status === 'completed' && end.resourceId === reader);
    assert.deepEqual(end.artifacts, []);
    active.delete('reader');
    t.data.probes.push({ ...probe, protocol: protocol(child) });
  }
}

function* readPatch(path) {
  const first = yield* call('read', { path });
  const notice = first.match(/\n\n\[Showing lines 1-(\d+) of (\d+)\. Use offset=(\d+) to continue\.\]$/);
  if (!notice) return [first];
  const offset = Number(notice[3]);
  assert.equal(offset, Number(notice[1]) + 1);
  const second = yield* call('read', { path, offset });
  assert.ok(!second.includes(' to continue.]'));
  return [first, second];
}

export function* script(t, stage) {
  const id = t.fixture.id;
  if (stage === 'prior') {
    yield* produce(t, true);
    t.data.oldRead = yield* readPatch(t.prior.path);
  } else if (stage === 'main') {
    if (id === 'idle') {
      assert.equal(yield* call('read', { path: 'rate.txt' }), base['rate.txt']);
      return;
    }
    yield* produce(t, false);
    if (id === 'refs') yield* probes(t, stage);
  } else {
    if (t.main) t.data.pages = yield* readPatch(t.main.path);
    if (id === 'refs') {
      t.data.oldAgain = yield* readPatch(t.prior.path);
      yield* probes(t, stage);
    }
  }
}
