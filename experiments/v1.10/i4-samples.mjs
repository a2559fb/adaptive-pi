import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { redactSensitiveText } from '../../src/memory/provenance.ts';

export const word = 'ochrevalley';
export function material(at = 0, value = 1, count = 100) {
  const text = Array.from({ length: count }, (_, i) => {
    const label = i === 0 ? word : 'fixture';
    return `+${label} row ${i + 1} `.padEnd(55, '.') + (i + 1 === at ? value : 0);
  }).join('\n');
  assert.equal(Buffer.byteLength(text), 57 * count - 1);
  return text;
}
export function prompts(long) {
  return [0, 1, 0, 2].map(value => material(long ? 96 : 17, value, long ? 100 : 24));
}

// Offline ground truth only. No session entries or digest tables go to the script.
export function occurrences(grant, history, record) {
  if (!grant?.allowed || !grant.project || !grant.session || grant.role !== 'user' ||
      grant.project !== history.project || grant.session !== history.session ||
      record.scope.projectId !== grant.project || record.scope.sessionId !== grant.session ||
      record.source.type !== grant.role || record.metadata.sourceActor !== grant.role) return;
  const rows = [];
  for (const [i, entry] of history.items.entries()) {
    if (entry.role !== grant.role) continue;
    const hash = createHash('sha256').update(redactSensitiveText(entry.text.trim())).digest('hex').slice(0, 32);
    if (hash === record.metadata.contentHash) rows.push(i);
  }
  return rows;
}
