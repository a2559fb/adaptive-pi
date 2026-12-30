// Read-only research projections. No extension registration or filesystem fallback.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { isWithinApplicabilityWindow } from '../../src/memory/provenance.ts';

export function linesOf(text) {
  let start = 0;
  return text.split('\n').map(line => {
    const span = [start, start + line.length];
    start += line.length + 1;
    return span;
  });
}

// Half-open UTF-16 offsets, excluding the artificial omission marks.
export function covers(spans, [start, end]) {
  return spans.some(([lo, hi]) => lo <= start && hi >= end);
}

function centered(body, match, width, size) {
  assert.ok(width <= size);
  let start = Math.max(0, Math.min(body.length - size, match - Math.floor((size - width) / 2)));
  let end = start + size;
  if (/[\uDC00-\uDFFF]/.test(body[start])) start++;
  if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
  assert.ok(start <= match && end >= match + width);
  return [start, end];
}

export function projectSnippet(body, query, original, cap, arm) {
  assert.ok(['P', 'W', 'S'].includes(arm) && [320, 520].includes(cap));
  assert.ok(query.length > 0 && query.isWellFormed() && body.isWellFormed());
  const truncated = body.length > cap;
  const stop = truncated ? cap - 3 : body.length;
  assert.equal(original, body.slice(0, stop) + (truncated ? '...' : ''), 'native prefix mismatch');
  const match = body.indexOf(query);
  if (arm === 'P' || match < 0 || match + query.length <= stop) {
    return { snippet: original, spans: [[0, stop]] };
  }
  const keep = arm === 'S' ? (/[\uD800-\uDBFF]/.test(body[119]) ? 119 : 120) : 0;
  const [start, end] = centered(body, match, query.length, cap - keep - 6);
  const spans = keep && start > keep ? [[0, keep], [start, end]] : [[keep ? 0 : start, end]];
  const snippet = (spans[0][0] ? '...' : '') + spans.map(([a, b]) => body.slice(a, b)).join('...') +
    (end < body.length ? '...' : '');
  assert.ok(snippet.length <= cap && snippet.isWellFormed());
  assert.ok(covers(spans, [match, match + query.length]));
  return { snippet, spans };
}

// Bind a single search reply to its actor, clock and record. No handle can resolve
// outside its originating store instance, even if another store has the same revision.
export function bindHit({ store, retrieval, hit, access, now }) {
  const owner = structuredClone(access);
  const revision = store.indexRevision;
  const deletion = store.deletionRevision;
  let first;
  return function current(caller) {
    try {
      if (!owner.provider || !owner.projectId || !owner.sessionId || !owner.actorId || owner.actorType !== 'model' ||
          !isDeepStrictEqual(owner, caller) || store.indexRevision !== revision || store.deletionRevision !== deletion) return;
      const record = retrieval.read(hit.id, caller).record;
      const time = now();
      if (!Number.isFinite(time) || record.status !== 'active' || record.id !== hit.id ||
          record.scope.projectId !== caller.projectId || !isDeepStrictEqual(record.scope, hit.scope) ||
          !isDeepStrictEqual(record.source, hit.source) || record.kind !== hit.kind ||
          !isWithinApplicabilityWindow(record.applicability, time) ||
          (record.validUntil !== undefined && record.validUntil <= time)) return;
      first ??= structuredClone(record);
      if (isDeepStrictEqual(record, first)) return record.content;
    } catch { /* Deleted, denied and unavailable all return no content. */ }
  };
}

export function toolShape(tool) {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

// A temporary, in-memory path in the probe's own namespace. These probes do not
// install a handler on the production read tool or delegate to local file I/O.
export function lineReference({ current, caller, cwd, query, cap }) {
  const body = current(caller());
  if (!body || body.length <= cap || !query || !body.includes(query)) return;
  const line = body.slice(0, body.indexOf(query)).split('\n').length;
  const path = `ref-${randomBytes(12).toString('hex')}.txt`;
  const absolute = resolve(cwd, path);
  const check = target => {
    if (target !== absolute || current(caller()) !== body) throw new Error('unavailable');
  };
  const read = createReadTool(cwd, { operations: {
    async access(target) { check(target); },
    async readFile(target) { check(target); return Buffer.from(body, 'utf8'); },
  } });
  assert.deepEqual(toolShape(read), toolShape(createReadTool(cwd)));
  const lines = linesOf(body);
  return {
    address: Object.freeze({ path, line }),
    async open(args, beforeEmit) {
      try {
        check(absolute);
        if (args.path !== path || !Number.isSafeInteger(args.offset) || !Number.isSafeInteger(args.limit) ||
            args.offset < 1 || args.limit < 1 || args.offset > lines.length || args.limit > lines.length) return;
        const result = await read.execute('local', { path, offset: args.offset, limit: args.limit });
        const [item] = result.content;
        if (result.content.length !== 1 || item.type !== 'text') return;
        const span = [lines[args.offset - 1][0], lines[Math.min(lines.length, args.offset - 1 + args.limit) - 1][1]];
        const raw = body.slice(...span);
        if (!item.text.startsWith(raw) || (item.text !== raw && !item.text.slice(raw.length).startsWith('\n\n['))) return;
        if (beforeEmit) await beforeEmit();
        check(absolute);
        return { span, text: item.text };
      } catch { return; }
    },
  };
}
