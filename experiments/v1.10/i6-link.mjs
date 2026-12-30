// Research-only, one writer and one authorized project/session per ledger.
// Never use a text match to select the entry for P or T.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { buildSessionProjection } from '@earendil-works/pi-coding-agent';
import { pathTo } from './i5-tree.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export function unchanged(message, contentHash) {
  const blocks = message?.content;
  return message?.role === 'user' && Array.isArray(blocks) && blocks.length === 1 &&
    blocks[0].type === 'text' && typeof blocks[0].text === 'string' &&
    hash(blocks[0].text).slice(0, 32) === contentHash;
}

// The short path must be new with respect to this start, not just part of
// the current branch. A detached/overlong tail is a miss, not a partial match.
export function inspect(manager, token, context = []) {
  let reads = 0;
  const miss = () => ({ reads, P: null, L: null, U: null, E: false });
  if (!token || !token.base || !token.session || !token.cwd || !token.file ||
      token.file !== manager.getSessionFile() || token.cwd !== manager.getCwd() ||
      token.session !== manager.getSessionId()) return miss();
  const seen = new Set(), users = [];
  let id = manager.getLeafId();
  while (id !== token.base) {
    if (!id || seen.has(id) || reads === 32) return miss();
    seen.add(id);
    reads++;
    const entry = manager.getEntry(id);
    if (entry?.id !== id) return miss();
    if (entry.type === 'message' && entry.message.role === 'user') users.push(entry);
    id = entry.parentId;
  }
  if (manager.getEntry(id)?.id !== id) return miss();
  // getEntry(base) is a fixed extra lookup, separately counted.
  const identity = users.filter(e => token.object.has(e.message));
  const target = identity.length === 1 && unchanged(identity[0].message, token.contentHash) ? identity[0].id : null;
  // L/U/E below are controls only; the context hook's messages may be copies.
  const matched = users.filter(e => unchanged(e.message, token.contentHash));
  return { reads, baseChecked: true, P: target, L: matched[0]?.id ?? null,
    U: matched.length === 1 ? matched[0].id : null,
    E: users.some(e => context.includes(e.message)) };
}

export function ledger(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA page_size=4096;
    CREATE TABLE IF NOT EXISTS links (
      journal TEXT NOT NULL, entry TEXT NOT NULL, origin INTEGER NOT NULL CHECK(origin IN (0,1)),
      PRIMARY KEY (journal,entry)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS one_origin ON links(journal) WHERE origin=1;`);
  const add = db.prepare('INSERT INTO links VALUES(?,?,?)');
  const get = db.prepare('SELECT entry,origin FROM links WHERE journal=? ORDER BY entry');
  return { db, put: (j, e, first) => add.run(j, e, Number(first)), entries: j => get.all(j), close: () => db.close() };
}

// Return a single independently authorized projection. The trust service in
// the fixture, not the ledger, vouches for source generations and branch cut.
export function deliver(sources, binding, journalId, target, live, beforeEmit) {
  const grant = structuredClone(binding);
  const { manager, journal, links } = sources;
  function read() {
    const { actor, now, cancelled, allow } = live();
    if (!same(grant, actor) || !grant.projectId || !grant.generation || !grant.journalGeneration ||
        cancelled || !Number.isFinite(now) || !Number.isFinite(grant.until) || now >= grant.until ||
        !Number.isSafeInteger(grant.acl) || !Number.isSafeInteger(grant.control) || !grant.end ||
        grant.session !== manager.getSessionId() || grant.project !== manager.getCwd() ||
        !grant.provider || !grant.actor || !grant.readerSession || !grant.originalAccess ||
        !sources.authorized(grant, journalId, target)) return;
    const { record } = journal.readAsMemory('journal:' + journalId, {
      actorType: 'model', actorId: grant.actor, provider: grant.provider,
      projectId: grant.projectId, sessionId: grant.readerSession,
    });
    if (record.id !== 'journal:' + journalId || record.scope.sessionId !== grant.session ||
        record.scope.projectId !== grant.projectId || record.source.type !== 'user' ||
        !links.entries(journalId).some(row => row.entry === target)) return;
    // Only the target is requested. Do not serialize neighbors, tool calls or
    // reasoning, and never fall back to an edited-out source message.
    const path = pathTo(manager.getEntries(), grant.end, allow);
    if (!path?.some(e => e.id === target)) return;
    const messages = buildSessionProjection(path, grant.end).entries
      .filter(e => e.sourceEntry.id === target).flatMap(e => e.messages);
    if (messages.length !== 1 || !unchanged(messages[0], record.metadata.contentHash)) return;
    return { id: target, text: messages[0].content[0].text };
  }
  try {
    const first = read();
    if (!first) return;
    beforeEmit?.();
    if (same(first, read())) return first;
  } catch { return; }
}
