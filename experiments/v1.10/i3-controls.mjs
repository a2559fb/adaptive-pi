import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { ArtifactStore } from '../../src/context/context-pack.ts';
import { MemoryStore } from '../../src/memory/store.ts';
import { MemoryRetrieval } from '../../src/memory/retrieval.ts';
import { reader } from './i1-replay.mjs';
import { observeAppends, registry } from './i3-view.mjs';

const query = 'violetfield';
const body = 'background line\n'.repeat(54) + query;
const sibling = body + ' second';
const owner = { actorType: 'user', projectId: 'fixture', sessionId: 'past' };
const identifier = '00000000-0000-4000-8000-000000000001';

export function setup(source, cwd, { file, window = false } = {}) {
  let clock = 100, actor = reader;
  const now = () => clock;
  const store = new MemoryStore(file ?? ':memory:', { now });
  const other = file ? new MemoryStore(file, { now }) : undefined;
  const retrieval = new MemoryRetrieval(store, now);
  const put = (text, key = identifier, sink = store, until = 200) => {
    const allowedProviders = ['local'];
    if (source === 'J') {
      return 'journal:' + sink.journal.append({ id: key, sourceActor: 'user', messageRef: 'msg:past:user:1',
        projectId: owner.projectId, sessionId: owner.sessionId, rawText: text, retentionUntil: until, allowedProviders }, 'indexed').id;
    }
    return sink.write({ id: key, kind: 'semantic', content: text, scope: { allowedProviders }, validUntil: until,
      ...(window ? { applicability: { effectiveFrom: 90, effectiveUntil: 150 } } : {}) }, owner).id;
  };
  const id = put(body);
  const second = put(sibling, 'other', store, 180);
  const monitor = observeAppends(store);
  const engine = registry({ store, retrieval, now }, monitor, () => actor, cwd);
  function issue(term = query, options) {
    const start = monitor.stamp();
    const packet = retrieval.search({ query: term }, reader);
    return engine.issue(packet, term, start, options);
  }
  function args(page, arm, key = id) {
    const screen = page.screens[arm];
    const hit = screen.hits.find(h => h.id === key);
    return { ...(arm === 'O' ? { ref: hit.location.ref } : { id: key, view: screen.view }), offset: hit.location.line, limit: 1 };
  }
  return { id, second, store, other, monitor, retrieval, issue, args, put, open: engine.open,
    tick(t) { clock = t; }, switch(change) { actor = { ...reader, ...change }; },
    close() { monitor.close(); store.close(); other?.close(); } };
}

// Repeat each edge on clean fixtures, not on the already-invalid output of a prior test.
const changes = {
  cancel: (_f, controller) => controller.abort(),
  expired: f => f.tick(200), sibling_expired: f => f.tick(180),
  project: f => f.switch({ projectId: 'elsewhere' }), provider: f => f.switch({ provider: 'other' }),
  actor: f => f.switch({ actorId: 'local/other' }), role: f => f.switch({ actorType: 'user' }),
  session: f => f.switch({ sessionId: 'third' }), scope: f => f.switch({ allowObservations: false }),
  deletion_epoch: f => f.store.bumpDeletionRevision(), unknown_index: f => f.store.bumpIndexRevision(),
  deleted: f => f.store.deleteRecord(f.id, owner), sibling_deleted: f => f.store.deleteRecord(f.second, owner),
  replaced_equal: f => { f.store.deleteRecord(f.id, owner); f.put(body); },
  replaced_different: f => { f.store.deleteRecord(f.id, owner); f.put(body + ' altered'); },
  external_append: f => f.put('external', 'another', f.other),
  external_recreate: f => { f.other.deleteRecord(f.id, owner); f.put(body, identifier, f.other); },
};
const structured = {
  revised: f => f.store.revise({ targetId: f.id, action: 'supersede', content: 'revision' }, owner),
  retracted: f => f.store.revise({ targetId: f.id, action: 'retract' }, owner),
  before_window: f => f.tick(89), after_window: f => f.tick(150),
};
export async function boundaries(source, cwd) {
  const scenarios = source === 'M' ? { ...changes, ...structured } : changes;
  const rejected = { search_emit: 0, before_open: 0, read_emit: 0 };
  for (const [name, apply] of Object.entries(scenarios)) {
    for (const point of Object.keys(rejected)) {
      for (const arm of point === 'search_emit' ? ['both'] : ['O', 'V']) {
        const file = name.startsWith('external') ? join(cwd, `${source}-${name}-${point}-${arm}.sqlite`) : undefined;
        const f = setup(source, cwd, { file, window: name.endsWith('_window') });
        try {
          const controller = new AbortController();
          let called = 0;
          const change = () => { apply(f, controller); called++; };
          const options = { signal: controller.signal };
          const page = f.issue(query, point === 'search_emit' ? { ...options, beforeEmit: change } : options);
          if (point === 'search_emit') assert.equal(page, undefined, name);
          else {
            const args = f.args(page, arm);
            assert.equal(await f.open(args), query);
            if (point === 'before_open') change();
            assert.equal(await f.open(args, point === 'read_emit' ? { beforeEmit: change } : {}), undefined, name);
          }
          assert.equal(called, 1, `missing transition: ${name}`);
          rejected[point]++;
        } finally { f.close(); }
      }
    }
  }
  return { transitions: Object.keys(scenarios), rejected };
}

export async function collisions(source, cwd) {
  const f = setup(source, cwd);
  try {
    const first = f.issue();
    const before = f.monitor.stamp();
    const third = f.put('differentvalley\n' + 'unrelated\n'.repeat(80) + 'outside', 'third');
    const next = f.issue('differentvalley');
    assert.equal(f.monitor.stamp().revision - before.revision, 1);
    const read = createReadTool(cwd);
    const local = 'ordinary file';
    writeFileSync(join(cwd, f.id), local, { flag: 'wx' });
    const content = async () => (await read.execute('file', { path: f.id })).content[0].text;
    assert.equal(await content(), local);
    for (const arm of ['O', 'V']) {
      const args = f.args(first, arm);
      assert.equal(await f.open(args), query);
      assert.equal((await f.open(f.args(next, arm, third))).split('\n')[0], 'differentvalley');
      assert.equal(await f.open({ ...args, path: f.id }), undefined);
      for (const bad of [{ offset: 0 }, { offset: 56 }, { limit: 0 }, { limit: 0.5 }, { limit: 1000 }]) {
        assert.equal(await f.open({ ...args, ...bad }), undefined);
      }
    }
    const a = f.args(first, 'O'), b = f.args(first, 'V');
    const { view, ...bare } = b;
    for (const invalid of [bare, { ...a, ref: f.id }, { ...a, ref: view }, { ...b, view: a.ref },
      { ...b, view: next.screens.V.view }, { ...b, id: third }, { ...a, ...b }, { ...b, id: 'missing' }]) {
      assert.equal(await f.open(invalid), undefined);
    }
    assert.equal(f.retrieval.read(f.id, reader).record.content, body);
    first.release();
    assert.equal(await f.open(a), undefined);
    assert.equal(await f.open(b), undefined);
    assert.equal(await content(), local);
    assert.ok(next.valid());
    return { ordinary_file_unchanged: true, previous_page_survived_append: true, mixed_inputs_refused: true };
  } finally { f.close(); }
}

export async function artifacts(cwd) {
  const store = new ArtifactStore(join(cwd, 'artifacts'));
  const add = (id, content) => store.writeTextArtifact({ id, kind: 'patch', filename: 'result.patch', content });
  const read = createReadTool(cwd);
  const sha = text => createHash('sha256').update(text).digest('hex');
  const a = add('one', '-initial\n+first');
  const fetch = async () => (await read.execute('file', { path: a.path })).content[0].text;
  assert.equal(sha(await fetch()), a.hash);
  const b = add('two', '-initial\n+other');
  assert.equal(b.path, a.path);
  assert.notEqual(a.hash, b.hash);
  assert.equal(store.getArtifact(a.id).hash, a.hash);
  const reopened = new ArtifactStore(store.baseDir);
  const current = sha(await fetch());
  assert.equal(current, b.hash);
  return { old_path_reads_new_bytes: current !== a.hash, original_metadata_in_first_store: true,
    id_resolves_after_new_store: !!reopened.getArtifact(a.id) };
}

// Matching generation labels across different connections are not version proof.
export function reopened(source, cwd) {
  const file = join(cwd, `reset-${source}.sqlite`);
  const once = () => {
    const store = new MemoryStore(file, { now: () => 100 });
    try {
      const value = new MemoryRetrieval(store, () => 100).read(source === 'J' ? 'journal:' + identifier : identifier, reader);
      return { local: store.indexRevision, id: value.record.id, content: value.record.content };
    } finally { store.close(); }
  };
  const f = setup(source, cwd, { file });
  f.close();
  const before = once();
  const edit = new MemoryStore(file, { now: () => 100 });
  try { edit.deleteRecord(before.id, owner); f.put(body + ' replacement', identifier, edit); }
  finally { edit.close(); }
  const after = once();
  assert.equal(before.id, after.id);
  assert.notEqual(before.content, after.content);
  return { same_id: true, same_local_generation: before.local === after.local, different_content: true };
}
