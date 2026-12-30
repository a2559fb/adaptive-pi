import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { ActionObserver } from '../../src/action/receipt.ts';
import { ArtifactStore } from '../../src/context/context-pack.ts';
import { DeterministicIndexer } from '../../src/memory/indexing.ts';
import { MemoryRetrieval } from '../../src/memory/retrieval.ts';
import { MemoryStore } from '../../src/memory/store.ts';
import { assessEvidence } from '../../src/state/evidence.ts';
import { registerMemoryTools } from '../../src/tools/memory.ts';
import { material, word } from './i4-samples.mjs';

const owner = { actorType: 'user', projectId: 'fixture', sessionId: 'origin' };
const viewer = { project: 'fixture', session: 'after', member: 'root', branch: 'main', provider: 'local', model: 'script',
  domain: 'read', contextEpoch: 0, aclEpoch: 0, controlVersion: 1, allow: () => true,
  allowEvidence: () => true, discloseRetraction: () => true };
const id = '00000000-0000-4000-8000-000000000001';
const digest = s => createHash('sha256').update(s).digest('hex');
const line = text => text.split('\n')[16];
const now = () => 100;
const native = result => {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return result.content[0].text;
};

function actionReads(cwd, toolName, input, result) {
  const observer = new ActionObserver(now);
  const ctx = { cwd, actor: { provider: 'local', resourceId: 'local/script' }, controlVersion: 1 };
  const action = { toolName, toolCallId: 'full' };
  observer.observeCall({ ...action, input }, ctx);
  observer.noteResult({ ...action, details: result.details });
  const receipt = observer.observeEnd({ ...action, isError: false, durationMs: 1, result }, ctx);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.reads.length, 1);
  return receipt.reads;
}

function trustedEvidence(store, read, actor = viewer) {
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  store.db.exec('PRAGMA query_only=ON');
  try {
    const evidence = assessEvidence({ kind: 'memory', store, viewer: actor, read, observedAt: 100, now: 200 });
    assert.equal(changes(), before);
    return evidence;
  } finally { store.db.exec('PRAGMA query_only=OFF'); }
}
function memory(store, sessionId, time) {
  const tools = new Map();
  const access = { actorType: 'model', actorId: 'local/script', projectId: 'fixture', sessionId, provider: 'local' };
  const retrieval = new MemoryRetrieval(store, () => time);
  registerMemoryTools({ registerTool(t) { tools.set(t.name, t); } }, 'full', () => ({
    store, retrieval, accessFor: () => access, runtime: { recordExternalEvent() {} },
  }));
  return (name, args) => tools.get(name).execute('fixture', args, undefined, undefined, {
    sessionManager: { getSessionId: () => sessionId },
  });
}
function put(store, source, text) {
  const allowedProviders = ['local'];
  if (source === 'M') return store.write({ id, content: text, kind: 'semantic', scope: { allowedProviders } }, owner).id;
  const entry = store.journal.append({ id, projectId: owner.projectId, sessionId: owner.sessionId,
    messageRef: 'msg:origin:user:1', sourceActor: 'user', allowedProviders, rawText: text }, 'indexed');
  return 'journal:' + entry.id;
}
async function memoryPair(cwd, source, scenario, old, current) {
  const path = join(cwd, 'records.sqlite');
  const stage = new MemoryStore(path, { now });
  let first, address, prior, reads;
  try {
    const saved = put(stage, source, old);
    const invoke = memory(stage, 'before', 100);
    first = native(await invoke('memory_search', { query: word }));
    const { hits } = JSON.parse(first);
    assert.equal(hits.length, 1);
    address = { id: hits[0].id };
    assert.equal(address.id, saved);
    prior = await invoke('memory_read', address);
    reads = actionReads(cwd, 'memory_read', address, prior);
    if (scenario !== 'S') {
      assert.equal(stage.deleteRecord(saved, owner), true);
      assert.equal(put(stage, source, current), saved);
    }
  } finally { stage.close(); }
  const reopened = new MemoryStore(path, { now: () => 200 });
  try {
    const next = await memory(reopened, 'after', 200)('memory_read', address);
    const read = native(prior), after = native(next);
    assert.deepEqual(prior.details, JSON.parse(read));
    const a = JSON.parse(read).record, b = JSON.parse(after).record;
    const expected = s => source === 'J' ? s.slice(0, 3997) + '...' : s;
    assert.equal(a.content, expected(old));
    assert.equal(b.content, expected(current));
    assert.equal(b.id, address.id);
    assert.equal(line(b.content), line(current));
    let evidence;
    if (source === 'M') {
      const result = trustedEvidence(reopened, prior.details);
      evidence = { assessment: result?.validity ?? 'undisclosed' };
    } else {
      assert.equal(a.metadata.contentHash, digest(old).slice(0, 32));
      assert.equal(b.metadata.contentHash, digest(current).slice(0, 32));
      evidence = { equal_content_hash: a.metadata.contentHash === b.metadata.contentHash };
    }
    return { reads, first, read, priorBody: a.content, after, continuation: line(b.content), evidence };
  } finally { reopened.close(); }
}

// The original hash is a prior registration, not authorization to inspect the path.
export function registeredHash(db, grant) {
  if (!grant?.allowed || grant.provider !== 'local' || grant.project !== 'fixture' || grant.artifact !== 'earlier') return;
  return db.prepare('SELECT hash FROM artifact_index WHERE project_id=? AND id=?').get(grant.project, grant.artifact)?.hash;
}
async function filePair(cwd, source, scenario, old, current) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const path = source === 'F' ? 'guide.txt' : 'artifacts/result.patch';
  const abs = join(cwd, path);
  const dbPath = join(cwd, 'records.sqlite');
  const artifacts = join(cwd, 'artifacts');
  const save = (key, text) => {
    const store = new MemoryStore(dbPath, { now });
    try {
      const indexer = new DeterministicIndexer({ store, projectId: 'fixture' });
      const cache = new ArtifactStore(artifacts, { onRegister: r => indexer.indexArtifact(r) });
      const registered = cache.writeTextArtifact({ id: key, filename: 'result.patch', kind: 'patch', content: text,
        allowedProviders: ['local'] });
      assert.equal(registered.path, abs);
    } finally { store.close(); }
  };
  const gitView = () => ({ head: git('rev-parse', 'HEAD'), committed: git('show', `HEAD:${path}`),
    working: git('hash-object', '--no-filters', '--', path) });
  let previous;
  if (source === 'F') {
    git('init', '-q');
    writeFileSync(abs, current);
    git('add', path);
    git('-c', 'user.email=fixture', '-c', 'user.name=fixture', 'commit', '-q', '--no-gpg-sign', '-m', 'base');
    writeFileSync(abs, old);
    previous = gitView();
  } else save('earlier', old);
  const initial = createReadTool(cwd);
  const first = native(await initial.execute('first', { path, offset: 1, limit: 16 }));
  assert.deepEqual(first.split('\n').slice(0, 16), old.split('\n').slice(0, 16));
  const full = await initial.execute('full', { path });
  const read = native(full);
  assert.equal(read, old);
  const reads = actionReads(cwd, 'read', { path }, full);
  assert.equal(reads[0].id, path);
  if (scenario !== 'S') {
    unlinkSync(abs);
    if (source === 'F') writeFileSync(abs, current);
    else save('later', current);
  }
  const next = createReadTool(cwd);
  const continuation = native(await next.execute('next', { path: reads[0].id, offset: 17, limit: 1 }));
  const after = native(await next.execute('full', { path }));
  assert.equal(continuation.split('\n')[0], line(current));
  assert.equal(after, current);
  let evidence;
  if (source === 'F') {
    const fresh = gitView();
    assert.equal(fresh.committed, current);
    evidence = { same_head: previous.head === fresh.head, committed_is_prior: fresh.committed === old,
      same_working_object: previous.working === fresh.working };
  } else {
    const store = new MemoryStore(dbPath, { now });
    try {
      store.db.exec('PRAGMA query_only=ON');
      const hash = registeredHash(store.db, { allowed: true, project: 'fixture', provider: 'local', artifact: 'earlier' });
      assert.equal(hash, digest(old));
      evidence = { old_index_matches_path: hash === digest(after), old_id_in_new_registry: !!new ArtifactStore(artifacts).getArtifact('earlier') };
    } finally { store.close(); }
  }
  return { reads, first, read, priorBody: read, after, continuation, evidence };
}

export async function sourceMatrix(root) {
  const output = {};
  for (const s of ['F', 'A', 'M', 'J']) {
    const rows = {}, run = ['M', 'J'].includes(s) ? memoryPair : filePair;
    let base;
    const current = material();
    for (const [k, change] of Object.entries({ S: 0, H: 1, N: 17, T: 96, R: 0 })) {
      const cwd = join(root, s + k), old = material(change);
      mkdirSync(cwd);
      const observed = await run(cwd, s, k, old, current);
      base ??= observed;
      const same = Object.fromEntries(['reads', 'first', 'priorBody', 'read', 'after', 'continuation'].map(key =>
        [key, equal(observed[key], base[key])]));
      assert.ok(same.after && same.continuation);
      rows[k] = { same_as_stable: same, revision_in_receipt: observed.reads[0].revision !== undefined,
        original_line_preserved: line(old) === line(current), original_text_preserved: old === current, evidence: observed.evidence };
    }
    output[s] = rows;
  }
  return output;
}

export async function revisions(root) {
  const results = {};
  for (const scenario of ['same', 'different', 'restored', 'retract', 'append', 'delete', 'expire', 'restricted', 'fork']) {
    const path = join(root, `revision-${scenario}.sqlite`);
    const store = new MemoryStore(path, { now });
    const text = material(), changed = material(17);
    let read, head = id;
    try {
      store.write({ id, kind: 'semantic', content: text, scope: { allowedProviders: ['local'] },
        ...(scenario === 'expire' ? { validUntil: 200 } : {}) }, owner);
      read = (await memory(store, 'before', 100)('memory_read', { id })).details;
      const replace = (targetId, content) => store.revise({ targetId, action: 'supersede', content }, owner).replacement.id;
      if (['same', 'different', 'restored', 'restricted', 'fork'].includes(scenario)) head = replace(id, scenario === 'same' ? text : changed);
      if (scenario === 'restored') head = replace(head, text);
      if (scenario === 'fork') replace(id, text);
      if (scenario === 'retract') store.revise({ targetId: id, action: 'retract' }, owner);
      if (scenario === 'delete') store.deleteRecord(id, owner);
      if (scenario === 'append') store.write({ kind: 'semantic', content: 'unrelated' }, owner);
    } finally { store.close(); }
    const next = new MemoryStore(path, { now: () => 200 });
    try {
      const actor = scenario === 'restricted' ? { ...viewer, allow: row => row.id !== head } : viewer;
      const e = trustedEvidence(next, read, actor);
      if (['delete', 'expire', 'restricted', 'fork'].includes(scenario)) assert.equal(e, undefined);
      if (!e) { results[scenario] = { assessment: 'undisclosed' }; continue; }
      assert.equal(e.currentRevision, head);
      const invoke = memory(next, 'after', 200);
      const original = (await invoke('memory_read', { id })).details.record;
      const latest = (await invoke('memory_read', { id: e.currentRevision })).details.record;
      results[scenario] = { assessment: e.validity, old_id_status: original.status,
        old_id_same_text: original.content === read.record.content,
        same_revision: e.subject.revision === e.currentRevision, same_head_text: latest.content === read.record.content };
    } finally { next.close(); }
  }
  return results;
}
