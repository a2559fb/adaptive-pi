// Independently reopened, read-only sources. No observer in a writer receives
// the trial truth, the occurrence IDs from this verifier, or a chosen branch.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { SessionJournalStore } from '../../src/memory/journal.ts';
import { deliver, hash } from './i6-link.mjs';

const json = path => JSON.parse(readFileSync(path));
const marker = { A: 'opalharbor', B: 'sageforest' };
const content = code => hash(marker[code]).slice(0, 32);
const score = (target, id) => target ? (id ? id === target ? 'exact' : 'wrong' : 'miss') : id ? 'wrong' : 'held';
const words = { linear: 'ABA', reopen: 'ABA', fork: 'AA' };
const asText = m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text).join('');
function checkCase({ mode, arm, script, phase }, root, retry) {
  const { projectId, file, sessionId } = json(join(root, 'locator.json'));
  assert.equal(dirname(file), join(root, 'sessions'));
  const cwd = join(root, 'project');
  const crc = hash(readFileSync(file));
  const manager = SessionManager.open(file, dirname(file), cwd);
  assert.equal(manager.getSessionId(), sessionId);
  assert.equal(hash(readFileSync(file)), crc);
  const enabled = arm === 'probe' && mode !== 'off';
  const data = json(join(root, phase + '.json'));
  const more = retry ? json(join(root, 'retry.json')) : undefined;
  for (const part of more ? [data, more] : [data]) {
    assert.deepEqual([part.mode, part.arm, part.script, part.phase], [mode, arm, script, part === more ? 'retry' : phase]);
  }
  const attempts = [...data.attempts, ...more?.attempts ?? []];
  const db = new DatabaseSync(join(cwd, '.adaptive-pi', 'memory.sqlite'), { readOnly: true });
  const path = join(root, 'links.sqlite');
  const side = existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null;
  try {
    const journal = new SessionJournalStore(db);
    const access = { actorType: 'model', actorId: 'root', provider: 'envfixture', sessionId: 'reader', projectId };
    const rows = journal.listAuthorizedEntries(access).filter(r => r.sourceActor === 'user');
    const groups = [...new Set([...(words[script] ?? 'A') + (retry ? 'BA' : '')])];
    assert.equal(rows.length, mode === 'off' ? 0 : groups.length);
    for (const r of rows) {
      assert.equal(r.sessionId, sessionId);
      const key = groups.find(k => content(k) === r.contentHash);
      assert.ok(key);
      assert.equal(r.searchableText, mode === 'indexed' ? marker[key] : undefined);
    }
    const links = side?.prepare('SELECT journal,entry,origin FROM links ORDER BY journal,entry').all() ?? [];
    assert.equal(Boolean(side), links.length > 0);
    assert.equal(links.length, attempts.filter(a => a.context?.P).length);
    const messages = manager.getEntries().filter(e => e.type === 'message' && ['user', 'assistant', 'toolResult'].includes(e.message.role));
    assert.deepEqual(messages.slice(0, 2).map(e => asText(e.message)), ['opening', 'ready']);
    const trial = messages.slice(2);
    const users = trial.filter(e => e.message.role === 'user');
    const replies = trial.filter(e => e.message.role === 'assistant');
    const tools = trial.filter(e => e.message.role === 'toolResult').length;
    const missing = phase === 'stop' && ['before', 'user_end'].includes(script);
    const requested = words[script] ?? 'A';
    const original = missing ? '' : ({ change: 'B', steer: 'AA', follow: 'AA' }[script] ?? requested);
    const actual = original + (retry ? 'BA' : '');
    assert.deepEqual(users.map(e => asText(e.message)), [...actual].map(k => marker[k]));
    if (script === 'fork') {
      assert.equal(replies.length, 2);
      for (const [i, end] of replies.entries()) {
        const branch = manager.getBranch(end.id);
        assert.ok(branch.some(e => e.id === users[i].id));
        assert.ok(!branch.some(e => e.id === users[1-i].id));
      }
    }
    assert.equal(attempts.length, enabled ? requested.length + (retry ? 2 : 0) : 0);
    let payload = 0, origins = 0, branchChecks = 0;
    const scores = attempts.map((a, i) => {
      const initial = i < requested.length;
      const key = (requested + 'BA')[i];
      const first = !(requested + 'BA').slice(0, i).includes(key);
      const j = rows.find(r => r.contentHash === content(key));
      assert.equal(a.journal, j.id);
      assert.equal(a.first, first);
      const index = initial ? i : original.length + i - requested.length;
      const target = initial && (missing || script === 'change') ? null : users[index].id;
      const result = { first, eligible: target !== null,
        P: score(target, a.context?.P), T: score(target, a.turn?.P), L: score(target, a.context?.L),
        U: score(target, a.context?.U), E: a.context?.E ?? null,
        reads: a.context ? a.context.reads + Number(!!a.context.baseChecked) : 0,
        lateReads: a.turn ? a.turn.reads + Number(!!a.turn.baseChecked) : 0 };
      if ([result.P, result.T].includes('wrong')) throw new Error('identity or content mismatch');
      if (a.context?.P) {
        const saved = links.find(r => r.journal === j.id && r.entry === target);
        assert.ok(saved && saved.origin === Number(first));
        origins += saved.origin;
        payload += Buffer.byteLength(JSON.stringify([saved.journal, saved.entry, saved.origin]));
        // For forks each grant is independently issued for the requested end.
        // The association alone never gives access, even for indexed mode.
        const end = script === 'fork' ? replies[i].id : manager.getLeafId();
        const grant = { actor: 'root', provider: 'envfixture', readerSession: 'reader', project: cwd, session: sessionId,
          originalAccess: true, projectId, generation: 1, journalGeneration: 1, acl: 1, control: 1, until: 200, end };
        const sources = { manager, journal, links: { entries: id => links.filter(r => r.journal === id) },
          authorized: g => g.generation === 1 && g.journalGeneration === 1 && g.originalAccess };
        const run = (actor, point) => deliver(sources, actor, j.id, point,
          () => ({ actor, now: 100, cancelled: false, allow: () => true }));
        assert.equal(run(grant, target)?.id, target);
        assert.equal(run({ ...grant, originalAccess: false }, target), undefined);
        if (script === 'fork') {
          assert.equal(run(grant, users[1-i].id), undefined);
          branchChecks++;
        }
      }
      return result;
    });
    const frames = [...data.frames, ...more?.frames ?? []];
    const entries = trial.map(e => [e.message.role, e.message.content, e.message.stopReason ?? null]);
    const summary = { mode, script, opens: data.opens + (more?.opens ?? 0), frames: frames.length,
      users: users.length, replies: replies.length, tools, groups: rows.length, writes: links.length, origins,
      payload, branchChecks, scores };
    if (phase === 'stop') {
      summary.firstUser = !missing;
      summary.firstReply = replies.length === (retry ? 2 : 0) ? 'absent' : replies[0].message.stopReason;
      summary.oldOrigin = links.some(r => r.origin && r.journal === rows.find(j => j.contentHash === content('A')).id);
      summary.oldAppearances = links.filter(r => r.journal === rows.find(j => j.contentHash === content('A')).id).length;
    }
    return { summary, projection: { frames, entries, groups: rows.map(r => r.contentHash).sort() } };
  } finally { db.close(); side?.close(); }
}

export function recover(cases, retry) {
  assert.equal(process.permission?.has('net'), false);
  assert.equal(process.permission.has('child'), false);
  const normal = [], stops = [], bases = new Map();
  for (const [i, info] of cases.entries()) {
    if (retry && info.phase === 'normal') continue;
    const { summary, projection } = checkCase(info, join(process.cwd(), 'case-' + i), retry);
    if (info.phase === 'stop') { stops.push(summary); continue; }
    const key = info.mode + ':' + info.script;
    if (info.arm === 'base') { bases.set(key, projection); continue; }
    const base = bases.get(key);
    assert.deepEqual(projection.entries, base.entries);
    assert.deepEqual(projection.groups, base.groups);
    assert.equal(projection.frames.length, base.frames.length);
    for (const [index, frame] of projection.frames.entries()) {
      assert.equal(frame.input, base.frames[index].input, key + ': input');
      assert.equal(frame.tools, base.frames[index].tools, key + ': tools');
    }
    summary.sameSystem = projection.frames.every((f, n) => f.system === base.frames[n].system);
    summary.toolBytes = [...new Set(projection.frames.map(f => f.bytes))];
    normal.push(summary);
  }
  return { normal, stops };
}
