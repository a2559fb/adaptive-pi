// Component controls only. No rejected reference, body or error detail is sent to a session.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore, isProviderAllowed } from '../../src/context/context-pack.ts';
import { MemoryStore } from '../../src/memory/store.ts';
import { cost, issue, lookup, scope } from './k6-bound.mjs';

const receiver = { provider: 'env-k5', id: 'env-k5/reader' };
const allowed = ['env-k5'];
const text = 'local\n';

export function sample(folder, list = allowed) {
  const area = join(folder, 'area');
  mkdirSync(area, { recursive: true });
  const store = new ArtifactStore(area);
  const permits = [0, 1].map(i => {
    const agent = '00000000-0000-4000-8000-00000000000' + i;
    const source = { agent, trace: 'trace' + i, span: 'span' + i, root: 'old', worker: 'env-k5/worker',
      project: 'local', revision: 'rev', status: 'completed' };
    const record = store.writeTextArtifact({ id: 'patch:' + agent, kind: 'patch', content: text, revision: 'rev',
      filename: 'agent-' + agent + '.patch', allowedProviders: list, metadata: { agentId: agent } });
    return issue(folder, area, source, record, i);
  });
  const rights = { active: true, project: 'local', revision: 'rev', session: 'new',
    subject: 'fixture', receiver: receiver.id, epoch: 1, works: permits.map(p => p.source.agent) };
  const stats = cost();
  const guard = scope({ folder, area, session: 'new', current: () => rights, permits, stats });
  const request = { arm: 'B', stats, guard };
  const resolve = (ref, to = receiver) => lookup(store, ref, to, request);
  return { store, resolve, rights, guard, permits, stats };
}

export function controls(tmp) {
  const folder = join(tmp, 'positive');
  const { permits, resolve, store, guard, stats } = sample(folder);
  const p = permits[0];
  const id = 'patch:' + p.source.agent;
  assert.equal(resolve('artifact:' + id).path, p.path);
  assert.equal(resolve(id).path, p.path);
  assert.equal(resolve(p.path), undefined);
  guard.check();
  assert.equal(stats.bodies, 0);
  guard.result(p.path, text);
  assert.equal(stats.bodies, 1);
  const record = store.getArtifact(id);
  const db = new MemoryStore(':memory:');
  const pair = [];
  try {
    for (const allowedProviders of [allowed, ['other']]) {
      const item = { ...record, allowedProviders };
      db.upsertArtifactIndex(item, 'local');
      const row = db.db.prepare('SELECT * FROM artifact_index WHERE project_id=? AND id=?').get('local', id);
      assert.ok(row && row.path === p.path);
      pair.push({ allow: isProviderAllowed(item.allowedProviders, receiver.provider), row });
    }
  } finally { db.close(); }
  const rejected = {};
  for (const kind of ['missing', 'inactive', 'subject', 'receiver', 'epoch', 'project', 'session', 'revision',
    'work', 'wrongTarget', 'unknown', 'ambiguous', 'provider', 'pathProvider', 'recordGone', 'recordChange',
    'twin', 'newVersion', 'batch', 'beforeRead', 'inRead', 'changedResult', 'replay']) {
    const dir = join(tmp, kind);
    const c = sample(dir, ['provider', 'pathProvider'].includes(kind) ? ['other'] : allowed);
    const [a, b] = c.permits;
    const entry = join(dir, a.file);
    let sent;
    const ref = kind === 'unknown' ? 'unknown' : kind === 'pathProvider' ? a.path : 'artifact:' + id;
    switch (kind) {
      case 'missing': c.permits.splice(0); break;
      case 'inactive': c.rights.active = false; break;
      case 'work': c.rights.works = [b.source.agent]; break;
      case 'ambiguous': c.permits.push(a); break;
      case 'recordGone': unlinkSync(entry); break;
      case 'recordChange': writeFileSync(entry, '{}'); break;
      case 'twin': a.file = b.file; a.checksum = b.checksum; break;
      case 'newVersion':
        writeFileSync(join(dir, 'next'), text);
        renameSync(join(dir, 'next'), a.path);
        break;
      // Linked fixtures are covered separately in k6.test.mjs, never relax the SDK worker permissions.
      default: if (Object.hasOwn(c.rights, kind)) c.rights[kind] = 'other';
    }
    assert.throws(() => {
      const pending = [c.resolve(ref, kind === 'wrongTarget' ? { ...receiver, id: 'other' } : receiver)];
      if (kind === 'batch') {
        c.rights.works = [a.source.agent];
        pending.push(c.resolve(b.path));
      }
      if (kind === 'beforeRead') c.rights.active = false;
      c.guard.check();
      if (kind === 'inRead') {
        const result = readFileSync(a.path, 'utf8');
        c.rights.active = false;
        c.guard.result(a.path, result);
      }
      if (kind === 'changedResult') c.guard.result(a.path, 'changed');
      if (kind === 'replay') {
        c.guard.result(a.path, text);
        c.rights.epoch++;
        c.guard.check();
      }
      sent = pending;
    }, { message: 'unavailable' });
    assert.equal(sent, undefined);
    rejected[kind] = [c.stats.loads, c.stats.bodies];
  }
  return { equalRows: JSON.stringify(pair[0].row) === JSON.stringify(pair[1].row),
    allowed: pair.map(p => p.allow), rejected };
}
