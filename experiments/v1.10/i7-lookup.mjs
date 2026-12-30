// A host-side experiment on trusted, immutable v3 fixtures. Discovery never
// exposes raw JSON, UI search candidates, denied siblings or cost counters.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { buildSessionProjection, CURRENT_SESSION_VERSION, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { filterAndSortSessions } from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/session-selector-search.js';
import { pathTo } from './i5-tree.mjs';

export const blank = () => ({ scanned: 0, bytes: 0, parsed: 0, parseBytes: 0, cuts: 0 });
export const nonHeader = raw => Buffer.byteLength(raw.slice(raw.indexOf('\n') + 1));
export function preselect(raw, word, arm) {
  if (arm === 'P' || arm === 'N') return true;
  if (arm === 'R') return raw.includes(word);
  if (!['E', 'G'].includes(arm)) throw new Error('unknown arm');
  return (arm === 'G' && raw.includes('\\u')) || raw.includes(JSON.stringify(word).slice(1, -1));
}
function load(file, words, arm, cost) {
  const raw = readFileSync(file, 'utf8');
  const bytes = nonHeader(raw);
  cost.scanned++;
  cost.bytes += bytes;
  if (!words.some(word => preselect(raw, word, arm))) return;
  const [header, ...entries] = parseSessionEntries(raw);
  // Pi's general parser skips malformed lines. We require complete, single-line
  // records and reject a truncated fixture rather than projecting a partial view.
  if (header?.type !== 'session' || header.version !== CURRENT_SESSION_VERSION ||
      !raw.endsWith('\n') || entries.length + 2 !== raw.split('\n').length) throw new Error('invalid fixture');
  cost.parsed++;
  cost.parseBytes += bytes;
  return { header, entries };
}
function projectRows(data, project, session, end, cost) {
  if (data.header.cwd !== project || data.header.id !== session) throw new Error('scope');
  const chain = pathTo(data.entries, end, () => true);
  if (!chain) throw new Error('missing cut');
  cost.cuts++;
  return buildSessionProjection(chain, end).entries.flatMap(({ sourceEntry, messages }) => {
    if (sourceEntry.type !== 'message') return [];
    return messages.filter(m => ['user', 'assistant'].includes(m.role)).map(m => {
      const blocks = typeof m.content === 'string' ? [m.content] : m.content.filter(b => b.type === 'text').map(b => b.text);
      return { id: sourceEntry.id, role: m.role, blocks };
    });
  });
}
export const matches = (entry, word) => entry.role === 'user' && entry.blocks.some(block => block.includes(word));

// Authorization of the closed file inventory and every cut comes from the
// fixture at both boundaries, not from the content or the reference. This is
// deliberately not a production API, cache lease or general JSON validator.
export function view(scope, live) {
  const expected = structuredClone(scope);
  const { project, dir, files } = expected;
  const issued = new WeakMap();
  let savedList;
  function valid() {
    const { actor, now, cancelled, allow } = live();
    return same(expected, actor) && !cancelled && Number.isFinite(now) && Number.isFinite(actor.until) && now < actor.until &&
      !!actor.reader && !!actor.actor && !!actor.provider && !!project && !!dir && actor.rawHost && actor.readHistory &&
      Number.isSafeInteger(actor.acl) && Number.isSafeInteger(actor.control) && files.length > 0 &&
      new Set(files.map(f => f.session)).size === files.length && files.every(f => f.session && f.epoch &&
        f.ends.length && new Set(f.ends).size === f.ends.length && f.ends.every(end => end && allow(f.session, end)));
  }
  async function search(words, arm, meter, { warm = false, beforeEmit } = {}) {
    try {
      if (!valid() || !Array.isArray(words) || !words.length || new Set(words).size !== words.length ||
          !words.every(w => typeof w === 'string' && w.trim()) || (arm !== 'P' && words.length !== 1)) return;
      let selected;
      if (arm === 'N') {
        if (!warm || !savedList) {
          const sessions = await SessionManager.list(project, dir);
          if (!valid() || sessions.length !== files.length ||
              !files.every(f => sessions.some(s => s.path === f.file && s.id === f.session))) return;
          savedList = sessions;
          // The listing consumes each full JSONL file, even the nonmatches.
          meter.scanned += files.length;
          meter.parsed += files.length;
          meter.bytes += expected.listBytes;
          meter.parseBytes += expected.listBytes;
        }
        selected = new Set(filterAndSortSessions(savedList, words[0], 'recent').map(s => s.id));
      }
      const candidates = new Set();
      const results = words.map(() => []);
      for (const f of files) {
        if (selected && !selected.has(f.session)) continue;
        const data = load(f.file, words, arm, meter);
        if (!data) continue;
        candidates.add(f.session);
        for (const end of f.ends) {
          const rows = projectRows(data, project, f.session, end, meter);
          for (const row of rows) for (let i = 0; i < words.length; i++) {
            if (matches(row, words[i])) results[i].push(Object.freeze({ session: f.session, end, entry: row.id }));
          }
        }
      }
      beforeEmit?.();
      if (!valid()) return;
      meter.candidates = candidates;
      for (const [i, page] of results.entries()) for (const ref of page) issued.set(ref, words[i]);
      return results;
    } catch { return; }
  }
  function open(ref, meter = blank(), beforeEmit) {
    try {
      if (!valid() || !issued.has(ref)) return;
      const { session, end, entry } = ref;
      const f = files.find(file => file.session === session && file.ends.includes(end));
      if (!f) return;
      const data = load(f.file, [issued.get(ref)], 'P', meter);
      const rows = projectRows(data, project, session, end, meter);
      const i = rows.findIndex(row => row.id === entry);
      if (i === -1 || !matches(rows[i], issued.get(ref))) return;
      const result = [rows[i-1] ?? null, rows[i], rows[i+1] ?? null];
      beforeEmit?.();
      if (valid()) return result;
    } catch { return; }
  }
  return { search, open };
}

// The known-entry control performs the same projection, without needing a
// previous search. Only the fully authorized fixture verifier uses it.
export function knownCut(manager, end) {
  const chain = pathTo(manager.getEntries(), end, () => true);
  if (!chain) return;
  return buildSessionProjection(chain, end).entries;
}
