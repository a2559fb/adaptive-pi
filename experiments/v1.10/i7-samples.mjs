import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { answer, user } from './i5-tree.mjs';
import { MemoryStore } from '../../src/memory/store.ts';
import { nonHeader } from './i7-lookup.mjs';

export const terms = { A: 'opalharbor', B: 'sageforest', C: 'basaltmark', D: 'radio\nsignal', none: 'tulipcoast' };
export const labels = ['single', 'repeat', 'fork', 'cut', 'hide', 'remove', 'insert', 'compact', 'assistant',
  'escaped', 'unicode', 'open', 'blocks'];
const { A, B, C, D } = terms;
export const digest = x => createHash('sha256').update(x).digest('hex');
export const inventory = dir => Object.fromEntries(readdirSync(dir).sort().map(f => [f, digest(readFileSync(join(dir, f)))]));
const text = t => ({ type: 'text', text: t });

// Truth is maintained from the scripted sequence, not by searching the JSONL
// or using the SDK's projection. Only scope (not the truth map) goes to view().
export function makeWorld(dir, padding) {
  // Virtual project name keeps the native fuzzy selector independent of TMPDIR.
  const project = '/pi-i7';
  const files = [], truth = new Map();
  let listBytes = 0;
  for (const name of labels) {
    const m = SessionManager.create(project, dir);
    const session = m.getSessionId();
    let path = [];
    const ends = [];
    function add(role, ...blocks) {
      const message = role === 'user' ? user(blocks.map(text)) : answer(blocks[0]);
      const id = m.appendMessage(message);
      path.push({ id, role, blocks });
      return id;
    }
    const ask = (...blocks) => add('user', ...blocks);
    const reply = s => add('assistant', s);
    const finish = () => {
      const end = m.getLeafId();
      ends.push(end);
      truth.set(session + ':' + end, path.slice());
    };
    for (let n = 0; n < padding; n++) { ask('x'.repeat(128)); reply('y'.repeat(256)); }
    ask(C);
    const base = reply('ready');
    if (name === 'fork') {
      const shared = ask(A);
      reply('left');
      finish();
      m.branch(shared);
      path = path.slice(0, -1);
      reply('right');
      finish();
    } else if (name === 'cut') {
      ask('neutral'); reply('left'); finish();
      m.branch(base);
      ask(A); reply('right');
    } else {
      if (name === 'blocks') ask('radio', 'signal');
      else if (name === 'escaped') ask(D);
      else ask(['insert', 'assistant'].includes(name) ? 'neutral' : A);
      const target = path.at(-1);
      if (name !== 'open') reply(name === 'assistant' ? A : 'one');
      switch (name) {
        case 'repeat': ask(A); reply('two'); break;
        case 'hide':
          m.appendContextEdit(target.id, null);
          path = path.filter(e => e !== target);
          break;
        case 'remove': case 'insert': {
          const replacement = name === 'remove' ? B : A;
          m.appendContextEdit(target.id, { content: [text(replacement)] });
          target.blocks = [replacement];
          break;
        }
        case 'compact': {
          const kept = ask('neutral'); reply('two');
          m.appendCompaction(A, kept, 500);
          path = path.slice(-2);
          break;
        }
      }
      finish();
    }
    const file = join(dir, name + '.jsonl');
    renameSync(m.getSessionFile(), file);
    if (name === 'unicode') {
      const before = readFileSync(file, 'utf8');
      const after = before.replace(A, '\\u006f' + A.slice(1));
      assert.notEqual(before, after);
      const parse = raw => raw.trimEnd().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(parse(before), parse(after));
      writeFileSync(file, after);
    }
    listBytes += nonHeader(readFileSync(file, 'utf8'));
    files.push({ file, session, ends, epoch: 1 });
  }
  const scope = { project, dir, files, listBytes, actor: 'host', reader: 'later', provider: 'envfixture',
    acl: 1, control: 1, rawHost: true, readHistory: true, until: 200 };
  return { scope, truth };
}

// A pair of explicitly controlled histories with one common Pi representation.
// Earlier, unobserved attempts are NOT inferred from timestamp or content.
export function identity(scope, useCandidate) {
  const { session, ends: [end], file } = scope.files[0];
  const observations = [];
  for (const kind of ['refs', 'indexed']) {
    function history(lost) {
      const store = new MemoryStore(':memory:', { now: () => 100 });
      const access = { actorType: 'model', actorId: 'caller', projectId: 'pi-i7', provider: 'envfixture', sessionId: 'later' };
      const input = { projectId: 'pi-i7', sessionId: session, sourceActor: 'user', rawText: A,
        id: 'original', capturedAt: 100, messageRef: 'user:1', contentRef: 'input:1' };
      try {
        if (lost) store.journal.append(input, kind);
        const proposed = lost ? 'retry' : 'original';
        const associated = store.journal.append({ ...input, id: proposed }, kind);
        const rows = store.journal.listAuthorizedEntries(access);
        assert.equal(rows.length, 1);
        return { created: associated.id === proposed, visible: { rows,
          record: store.journal.readAsMemory('journal:' + associated.id, access),
          entries: SessionManager.open(file, scope.dir, scope.project).getEntries(),
          result: useCandidate(session, end) } };
      } finally { store.close(); }
    }
    const initial = history(false), later = history(true);
    assert.deepEqual(initial.visible, later.visible);
    assert.equal(initial.created, true);
    assert.equal(later.created, false);
    observations.push({ kind, equalInputs: true, identicalOrigin: false });
  }
  return observations;
}
