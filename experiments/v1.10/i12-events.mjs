// Local position diagnostics, not grants or a message-reading API. Single
// writer, append-only test sessions with no tree navigation during a request.
import assert from 'node:assert/strict';

export const scripts = [
  'plain', 'extension', 'transform', 'custom', 'next',
  'preSteer', 'preSame', 'preFollow', 'steer', 'follow', 'serial', 'batch', 'reverse',
  'read', 'write', 'writeNote', 'writeSteer', 'writeFollow', 'pulse', 'forced',
  'retry', 'retrySteer', 'retryFollow', 'retryWrite', 'again', 'reopen',
];
export const arms = ['L', 'R', 'N', 'B', 'H', 'T'];

// For these closed fixtures, every contributing entry has exactly one message.
// A recovery edit removes an assistant from the effective view, not the branch.
function after(branch, cut, positions) {
  const order = new Map();
  let parent = null;
  for (const row of branch) {
    assert.ok(row.id && row.parentId === parent && !order.has(row.id), 'invalid chain');
    order.set(row.id, order.size);
    parent = row.id;
  }
  const boundary = cut === null ? -1 : order.get(cut);
  assert.notEqual(boundary, undefined, 'unknown cut');
  let previous = -1;
  const result = [];
  for (const pos of positions) {
    const i = order.get(pos.entry);
    assert.ok(i > previous, 'misaligned projection');
    const source = branch[i];
    const role = source.type === 'custom_message' ? 'custom' : source.type === 'message' ? source.message.role : undefined;
    assert.ok(role && role === pos.role, 'unexpected source');
    if (role === 'user' && i > boundary) result.push(pos.entry);
    previous = i;
  }
  return result;
}

// The turn checkpoint is in memory, bound to one live manager and consumed
// once. Neither names nor text from the scheduler/scorekeeper enter here.
export function observer() {
  let active;
  return {
    start(manager) {
      if (active) { active = undefined; throw new Error('overlapping turns'); }
      const leaf = manager.getLeafId();
      assert.ok(leaf && manager.getEntry(leaf)?.id === leaf, 'missing anchor');
      const file = manager.getSessionFile(), session = manager.getSessionId(), cwd = manager.getCwd();
      assert.ok(file && session && cwd, 'unbound session');
      active = { manager, file, session, cwd, leaf };
      return leaf;
    },
    take(manager, signal) {
      const a = active;
      active = undefined;
      const live = () => a && a.manager === manager && !signal?.aborted && a.file === manager.getSessionFile() &&
        a.session === manager.getSessionId() && a.cwd === manager.getCwd();
      if (!live()) return null;
      const leaf = manager.getLeafId();
      const rows = [], seen = new Set();
      let id = leaf;
      while (id !== null) {
        if (!id || seen.has(id) || rows.length >= 128) return null;
        const row = manager.getEntry(id);
        if (!row || row.id !== id) return null;
        seen.add(id);
        rows.push(row);
        id = row.parentId;
      }
      if (!seen.has(a.leaf)) return null;
      const positions = manager.buildSessionProjection().entries.flatMap(e =>
        e.messages.map(m => ({ entry: e.sourceEntry.id, role: m.role })));
      let result;
      try { result = after(rows.reverse(), a.leaf, positions); } catch { return null; }
      return live() && leaf === manager.getLeafId() ? result : null;
    },
  };
}

export function compare(request, positions, branch, turn) {
  assert.ok(Array.isArray(turn), 'invalid turn checkpoint');
  const last = request.messages.findLastIndex(m => m.role === 'user');
  const L = last < 0 ? [] : [positions[last].entry]; // Map for scoring only.
  const end = positions.findLastIndex(p => p.role === 'assistant');
  const N = positions.slice(end + 1).filter(p => p.role === 'user').map(p => p.entry);
  const cut = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant')?.id ?? null;
  const H = after(branch, cut, positions);
  const input = request.reason === 'user';
  return { L, R: input ? L : [], N, B: input ? N : [], H, T: turn };
}

// Independent live truth: use the finalized object from the host subscription.
// Never match by text, queue order, turn index, or by position after a cut.
export function deliveries() {
  const pending = [];
  const used = new Set();
  return {
    end(message, event) {
      if (message.role === 'user') pending.push({ message, event });
    },
    flush(branch, positions) {
      const visible = new Set(positions.filter(p => p.role === 'user').map(p => p.entry));
      return pending.splice(0).map(({ message, event }) => {
        const rows = branch.filter(e => e.type === 'message' && e.message === message);
        assert.equal(rows.length, 1, 'not a unique occurrence');
        const id = rows[0].id;
        assert.ok(visible.has(id) && !used.has(id), 'invisible or reused user');
        used.add(id);
        event.entry = id;
        return id;
      });
    },
    done() { assert.equal(pending.length, 0, 'pending delivery'); },
  };
}
