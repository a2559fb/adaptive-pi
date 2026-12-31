// Internal only. Second process: no host registry, telemetry, route or project
// inputs. Only a fresh set of synthetic Pi session directories is readable.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

assert.equal(process.permission?.has('net'), false);
assert.equal(process.permission?.has('child'), false);
assert.equal(process.env.HOME, process.cwd());
assert.equal(process.env.PI_OFFLINE, '1');
const { AgentSession, SessionManager } = await import('@earendil-works/pi-coding-agent');
const { getUsageCostBreakdown } = await import('../../node_modules/@earendil-works/pi-coding-agent/dist/core/usage-totals.js');
const assistant = m => m?.role === 'assistant';
const physical = m => assistant(m) && m.api !== 'pi-virtual';
const success = m => !['error', 'aborted'].includes(m.stopReason);
const witness = ({ role, content, provider, model, stopReason, responseId, usage }) =>
  ({ role, content, provider, model, stopReason, responseId, usage });

function view(manager) {
  const { assistantMessages, tokens } = AgentSession.prototype.getSessionStats.call({
    sessionManager: manager, sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(),
    getContextUsage() { return undefined; },
  });
  const entries = manager.getEntries();
  const all = entries.filter(e => e.type === 'message' && assistant(e.message));
  const visible = manager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) =>
    messages.filter(physical).map(m => ({ id: sourceEntry.id, message: m })));
  const records = rows => rows.map(e => ({ id: e.id, ...witness(e.message) }));
  return { assistantMessages, tokens, groups: getUsageCostBreakdown(entries),
    F: records(all), K: records(all.filter(e => physical(e.message))), P: records(visible),
    S: records(all.filter(e => physical(e.message) && success(e.message))) };
}

for (let i = 0; i < 88; i++) {
  const dir = join(process.cwd(), `case-${i}`, 'sessions');
  const files = readdirSync(dir);
  assert.ok(files.length === 1 && files[0].endsWith('.jsonl'));
  const path = join(dir, files[0]);
  const manager = SessionManager.open(path, dir);
  const original = view(manager);
  const result = { original };
  if (original.K.length === 2) {
    const first = original.K[0].id;
    manager.branch(first);
    result.moved = view(manager);
    const next = manager.createBranchedSession(first);
    assert.ok(next && next !== path);
    result.copied = view(SessionManager.open(next, dir));
  }
  console.log(JSON.stringify(result));
}
