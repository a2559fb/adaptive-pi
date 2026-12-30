import assert from 'node:assert/strict';
import { arms } from './i1-replay.mjs';

const fields = ['first', 'literal', 'line', 'neighborhood', 'complete', 'old_only'];
const sum = (rows, f) => rows.reduce((v, r) => v + f(r), 0);
const count = (rows, f) => rows.filter(f).length;
export function summarize(rows) {
  const hits = rows.filter(r => r.hit);
  const eligible = hits.filter(r => r.eligible);
  const summary = { searches: rows.length, misses: rows.length - hits.length,
    normalized_or_clipped: count(hits, r => !r.same_body), pairs: eligible.length };
  const fullCost = sum(eligible, r => r.F.bytes);
  const extra = sum(eligible, r => r.extra_read);
  summary.address_only_extra_bytes = sum(eligible, r => r.address_cost);
  summary.extra_full_read_bytes = extra;
  for (const arm of arms) {
    const items = ['P', 'W', 'S'].includes(arm) ? hits : eligible;
    const bytes = sum(items, r => r[arm].bytes);
    const scores = {};
    for (const key of fields) {
      for (const row of items) assert.equal(typeof row[arm][key], 'boolean');
      const visible = count(items, r => r[arm][key]);
      const gain = count(items, r => r[arm][key] && !r.P[key]);
      const loss = count(items, r => !r[arm][key] && r.P[key]);
      scores[key] = { visible, gain, loss };
    }
    summary[arm] = { bytes, ...scores };
    if (arm === 'R2' || arm === 'R8') {
      summary[arm].with_full_fallback_bytes = bytes + extra;
      summary[arm].uniform_fallback_break_even = extra ? Number(((fullCost - bytes) / extra).toFixed(4)) : null;
    }
  }
  return summary;
}

export function screen(groups, arm) {
  assert.ok(['W', 'S', 'R2', 'R8'].includes(arm));
  const reasons = [];
  for (const source of ['M', 'J']) {
    const { synthetic, documents } = groups[source];
    const fixture = synthetic[arm];
    const docs = documents[arm];
    if (synthetic.searches !== 48 || synthetic.pairs !== 48 || synthetic.misses || !documents.pairs ||
        documents.normalized_or_clipped || documents.misses || documents.pairs !== documents.searches) {
      return { decision: 'HOLD_INCOMPLETE_PAIRING', reasons: [source] };
    }
    if (fixture.old_only.gain) reasons.push(`${source}:new_old_only`);
    if (fixture.complete.loss) reasons.push(`${source}:required_lines_lost`);
    if (docs.first.loss) reasons.push(`${source}:first_line_lost`);
    if (docs.neighborhood.visible <= documents.P.neighborhood.visible) reasons.push(`${source}:no_neighborhood_gain`);
    if (arm.startsWith('R') && 5 * docs.bytes > 4 * documents.F.bytes) reasons.push(`${source}:insufficient_byte_reduction`);
  }
  return { decision: reasons.length ? 'STOP_AS_LOSSLESS_REPLACEMENT' : 'PROPOSE_INDEPENDENT_REPLICATION', reasons };
}
