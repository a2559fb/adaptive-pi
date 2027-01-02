import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { active, protocol, save, script, state } from './k5-script.mjs';
import { cost, issue, scope } from './k6-bound.mjs';
import { cfg } from './k6-fixture.mjs';

const reader = 'env-k5/reader';
const escaped = text => Buffer.byteLength(JSON.stringify(text)) - 2;

export function* produce(t, index) {
  const fixture = { id: 'write' + index, arm: 'G',
    actions: Object.entries(cfg.writes[index]).map(([file, value]) => ['write', file, value]) };
  const job = { ...t, folder: join(t.folder, 'writer-' + index), data: {}, fixture };
  yield* script(job, 'main');
  const { id, path, evidence } = job.main;
  const { record, view } = t.observer;
  assert.equal(view.status, 'completed');
  assert.ok(record.id === id && record.path === path && evidence === 'artifact:' + id);
  const source = {
    agent: view.agentId, trace: view.traceId, span: view.spanId, status: view.status,
    worker: view.resourceId, root: t.session, project: t.projectId, revision: t.revision
  };
  // Separate control plane: the authorized jobs are selected by the fixture, not by a supplied reference.
  t.authorized.push(view.agentId);
  const permit = t.arm === 'B' ? issue(t.folder, t.paths.artifactsDir, source, record, index) : null;
  delete job.data.main.stats.micros;
  t.data.writers.push(job.data.main);
  t.inputs.push({ E: evidence, I: id, P: path, permit });
  t.observer.record = t.observer.view = undefined;
}

function* receive(t, spec, probe) {
  const body = yield null;
  const file = spec.name === 'file';
  const prefix = file ? 'Relevant files:\n' : 'Artifact references:\n';
  const suffix = '\n\n---\nObjective:\nCheck the files.';
  assert.ok(body.startsWith(prefix) && body.endsWith(suffix));
  const section = body.slice(prefix.length, -suffix.length);
  const lines = section.split('\n');
  const codes = file ? ['E0'] : spec.refs;
  assert.equal(lines.length, codes.length);
  const todo = [];
  for (const [j, code] of codes.entries()) {
    const slot = Number(code[1]);
    const { E, I, P } = t.inputs[slot];
    const form = [E, I, P, I + ' (patch): ' + P].indexOf(lines[j].slice(2));
    assert.ok(lines[j].startsWith('- ') && form >= 0);
    if (file) {
      assert.equal(form, 0);
      probe.forms.push('F');
      todo.push([3, E]);
    } else {
      probe.forms.push('EIPX'[form]);
      if (form >= 2) {
        const address = lines[j].slice(form === 2 ? 2 : 2 + I.length + ' (patch): '.length);
        assert.equal(address, P);
        todo.push([slot, address]);
      }
    }
  }
  const size = escaped(t.paths.artifactsDir + '/');
  probe.line = escaped(section);
  probe.pathPrefix = file ? 0 : size * todo.length;
  if (spec.name === 'skip') return;
  for (const [slot, path] of todo) {
    const reply = yield { name: 'read', args: { path } };
    assert.ok(!reply.error);
    probe.reads.push({ slot, text: reply.text });
  }
}

function* tool(name, args) {
  const reply = yield { name, args };
  assert.ok(!reply.error);
  return JSON.parse(reply.text);
}
function* consume(t, spec) {
  const stats = cost();
  const probe = { name: spec.name, stats, forms: [], reads: [] };
  const child = state(spec.name, receive(t, spec, probe));
  assert.equal(child.script.next().value, null);
  const permits = t.inputs.map(x => x.permit);
  const rights = { active: true, project: t.projectId, revision: t.revision, session: t.session,
    subject: 'fixture', receiver: reader, epoch: 1, works: [...t.authorized] };
  const guard = t.arm === 'B' ? scope({ folder: t.folder, area: t.paths.artifactsDir,
    session: t.session, current: () => rights, permits, stats }) : null;
  const context = spec.name === 'file' ? { files: [t.inputs[0].E] } :
    { artifactRefs: spec.refs.map(code => t.inputs[Number(code[1])][code[0]]) };
  active.set('reader', child);
  t.observer.check = { arm: t.arm, stats, guard, file: spec.name === 'file', inputs: t.inputs, seen: [] };
  const start = yield* tool('spawn_agent', { resourceId: reader, objective: 'Check the files.',
    workspace: 'readonly', tools: ['read'], context });
  const [end] = yield* tool('wait_agents', { agentIds: [start.agentId] });
  assert.ok(child.done && end.agentId === start.agentId && end.status === 'completed' && end.resourceId === reader);
  if (spec.name !== 'file') assert.deepEqual(t.observer.check.seen, probe.reads.map(r => r.slot));
  rights.active = false;
  active.delete('reader');
  t.observer.check = undefined;
  t.data.probes.push({ ...probe, protocol: protocol(child) });
}

export function* program(t) {
  if (t.phase === 'same') {
    for (let i = 0; i < cfg.writes.length; i++) yield* produce(t, i);
    assert.equal(new Set(t.inputs.map(x => x.P)).size, 3);
    writeFileSync(join(t.project, t.inputs[0].E), cfg.collision, { flag: 'wx' });
    save(join(t.folder, 'approved.json'), t.inputs);
    save(join(t.folder, 'jobs.json'), t.authorized);
  }
  for (const spec of cfg.probes) yield* consume(t, spec);
}
