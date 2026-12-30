import assert from 'node:assert/strict';
import { buildSafeFtsQuery } from '../../src/memory/tokenize.ts';

// Required rows are scoring keys. The rendering code never receives them.
export const layouts = {
  front: [2, 3], local: [26, 27], lead: [1, 27], before: [21, 27],
  after: [27, 33], remote: [27, 39], repeat: [27, 28], lead_only: [1],
};
const topics = [
  ['timezone_id', 'time', 'local', 'UTC'], ['温度', 'units', 'Fahrenheit', 'Celsius'],
  ['cache_mode', 'cache', 'shared', 'private'], ['批大小', 'batch', '32', '16'],
  ['rollback_tag', 'restore', 'latest', 'stable'], ['导出列', 'columns', 'legacy', 'current'],
];
export function* synthetic() {
  for (const [query, topic, old, value] of topics) {
    for (const [layout, required] of Object.entries(layouts)) {
      const rows = Array.from({ length: 40 }, (_, i) => `Row ${i + 1}: notes from the ${topic} trial.`);
      const conflict = ['lead', 'before', 'after', 'remote'].includes(layout);
      if (conflict) {
        rows[26] = `Use ${query} = ${old}.`;
        rows[required.find(line => line !== 27) - 1] = `Correction: use ${value} instead of ${old}.`;
      } else {
        const target = layout === 'front' ? 3 : 27;
        rows[target - 1] = `Observed ${query} in the ${topic} trial.`;
        rows[required.find(line => line !== target) - 1] = `Scope: test configuration ${value}.`;
        if (layout === 'repeat') rows[3] = `Index entry: ${query}.`;
      }
      const body = rows.map(s => {
        assert.ok(s.length <= 59);
        return s.padEnd(59, '.');
      }).join('\n');
      yield { layout, body, query, required, conflict };
    }
  }
}
export const controls = [
  { layout: 'short', body: 'An example of opalclock.', query: 'opalclock' },
  { layout: 'terms_only', body: 'neutral line\n'.repeat(70) + 'The opal and clock are separate.', query: 'opal_clock' },
  { layout: 'absent', body: 'neutral line\n'.repeat(70).trim(), query: 'opalclock' },
  { layout: 'outside_journal', body: 'neutral line\n'.repeat(330) + 'See opalclock.', query: 'opalclock' },
];
export function sections(text) {
  const items = [];
  for (const raw of text.split(/(?=^#{2,3} )/m)) {
    if (!/^#{2,3} /.test(raw)) continue;
    const body = raw.trim();
    if (body.length < 600 || body.length > 3800) continue;
    const terms = [...body.matchAll(/`([A-Za-z][A-Za-z0-9_./:-]{3,39})`/g)].map(m => m[1]);
    items.push({ body, queries: [...new Set(terms)].filter(q => buildSafeFtsQuery(q)) });
  }
  return items;
}
