import assert from 'node:assert/strict';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { blank, knownCut, view } from './i7-lookup.mjs';
import { digest, identity, inventory, makeWorld, terms } from './i7-samples.mjs';

const live = actor => ({ actor, now: 100, cancelled: false, allow: () => true });
const key = r => `${r.session}:${r.end}:${r.entry}`;
const sum = (a, b) => { for (const field of Object.keys(a)) a[field] += b[field]; };
const expected = (truth, word) => {
  const matches = new Map();
  for (const [cut, rows] of truth.entries()) {
    rows.forEach((r, i) => {
      if (r.role === 'user' && r.blocks.some(t => t.indexOf(word) >= 0)) {
        matches.set(cut + ':' + r.id, [rows[i-1] ?? null, r, rows[i+1] ?? null]);
      }
    });
  }
  return matches;
};
function direct(scope, truth) {
  let files = 0, cuts = 0, locations = 0;
  for (const f of scope.files) {
    const path = SessionManager.findById(scope.project, f.session, scope.dir);
    assert.equal(path, f.file);
    files++;
    const manager = SessionManager.open(path, scope.dir, scope.project);
    assert.equal(manager.getSessionId(), f.session);
    for (const end of f.ends) {
      cuts++;
      const projected = knownCut(manager, end);
      for (const word of Object.values(terms)) for (const [k, [, target]] of expected(truth, word)) {
        if (k !== f.session + ':' + end + ':' + target.id) continue;
        assert.equal(manager.getEntry(target.id)?.type, 'message');
        const found = projected.find(e => e.sourceEntry.id === target.id);
        const [message] = found.messages;
        assert.equal(message.role, 'user');
        assert.deepEqual(message.content.map(b => b.text), target.blocks);
        locations++;
      }
    }
  }
  return { files, cuts, locations };
}

export async function boundaries(scope) {
  const changes = {
    project: s => { s.actor.project = 'wrong'; }, session: s => { s.actor.files[0].session = 'other'; },
    subject: s => { s.actor.actor = 'other'; }, provider: s => { s.actor.provider = 'other'; },
    reader: s => { s.actor.reader = 'other'; }, end: s => { s.actor.files[0].ends[0] = 'other'; },
    branch: s => { s.allow = (_session, end) => end !== scope.files[0].ends[0]; },
    raw: s => { s.actor.rawHost = false; }, history: s => { s.actor.readHistory = false; },
    acl: s => { s.actor.acl++; }, control: s => { s.actor.control++; },
    expired: s => { s.now = scope.until; }, cancelled: s => { s.cancelled = true; },
    delete: s => { s.actor.files.shift(); }, replace: s => { s.actor.files[0].epoch++; },
  };
  for (const arm of ['P', 'N', 'R', 'E', 'G']) {
    let state = live(structuredClone(scope));
    const api = view(scope, () => state);
    const [[ref]] = await api.search([terms.A], arm, blank());
    assert.ok(api.open(ref));
    assert.equal(api.open({ ...ref }), undefined);
    assert.equal(view(scope, () => state).open(ref), undefined);
    for (const change of Object.values(changes)) for (const late of [false, true]) {
      for (const action of ['search', 'open']) {
        state = live(structuredClone(scope));
        let changed = false;
        const mutate = () => { changed = true; change(state); };
        if (!late) mutate();
        const meter = blank();
        const result = action === 'search' ? await api.search([terms.A], arm, meter, { beforeEmit: late ? mutate : undefined, warm: true }) :
          api.open(ref, meter, late ? mutate : undefined);
        assert.ok(changed);
        assert.equal(result, undefined);
        if (!late) assert.deepEqual(meter, blank());
      }
    }
  }
  return { changes: Object.keys(changes), arms: 5, stages: 4, forgedOrTransferred: 10 };
}

export async function measure(root, padding) {
  const dir = join(root, 'size-' + padding);
  const { scope, truth } = makeWorld(dir, padding);
  const before = inventory(dir);
  const api = () => view(scope, () => live(scope));
  const native = direct(scope, truth);
  const words = Object.values(terms);
  const rows = [], proof = [];
  const all = blank(), warm = blank(), batch = blank(), opens = blank();
  const covers = new Map();
  const nativeWarm = api();
  for (const [label, word] of Object.entries(terms)) {
    const wanted = expected(truth, word);
    const needed = new Set([...wanted.keys()].map(k => k.split(':')[0]));
    const distinct = new Set([...wanted.keys()].map(k => { const [f, , e] = k.split(':'); return f + ':' + e; }));
    const methods = {};
    for (const arm of ['P', 'N', 'R', 'E', 'G']) {
      const v = api(), meter = blank();
      const [refs] = await v.search([word], arm, meter);
      const { candidates, ...cost } = meter;
      const returned = new Set(refs.map(key));
      assert.equal(returned.size, refs.length);
      const extra = refs.filter(r => !wanted.has(key(r))).length;
      const missed = [...wanted.keys()].filter(k => !returned.has(k)).length;
      const open = blank(), checks = [];
      for (const ref of refs) {
        const packet = v.open(ref, open);
        assert.deepEqual(packet, wanted.get(key(ref)));
        checks.push([key(ref), digest(JSON.stringify(packet))]);
      }
      assert.equal(extra, 0);
      if (arm === 'P') {
        assert.equal(missed, 0);
        sum(all, cost);
        sum(opens, open);
        covers.set(label, refs.map(key));
      }
      if (arm === 'N') {
        const accounting = blank();
        const [cached] = await nativeWarm.search([word], arm, accounting, { warm: true });
        assert.deepEqual(cached.map(key), refs.map(key));
        sum(warm, accounting);
      }
      methods[arm] = { files: candidates.size, excluded: [...needed].filter(s => !candidates.has(s)).length,
        unnecessary: [...candidates].filter(s => !needed.has(s)).length, correct: checks.length, missed, extra, ...cost };
      // This proof goes only through the local verifier's stdin, not to the archive.
      proof.push({ label, arm, checks, selected: [...candidates] });
    }
    rows.push({ label, sessions: needed.size, entries: distinct.size, positions: wanted.size, methods });
  }
  const pages = await api().search(words, 'P', batch);
  for (const [i, page] of pages.entries()) assert.deepEqual(page.map(key), covers.get(Object.keys(terms)[i]));
  delete batch.candidates;
  const single = api();
  const [hits] = await single.search([terms.A], 'P', blank());
  const twins = identity(scope, (session, end) => {
    const matched = hits.filter(r => r.session === session && r.end === end);
    assert.equal(matched.length, 1);
    return { matched, packet: single.open(matched[0]) };
  });
  const guards = padding === 0 ? await boundaries(scope) : undefined;
  assert.deepEqual(inventory(dir), before);
  return { data: { padding, listBytes: scope.listBytes, native, rows, all, warm, batch, opens, twins, guards }, proof };
}
