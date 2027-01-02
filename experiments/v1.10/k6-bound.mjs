// Only for a fixed, independently authorized local manifest; never look up a raw user-supplied path.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './k4-capture.mjs';
import { stamp } from './k5-capture.mjs';
import { isProviderAllowed } from '../../src/context/context-pack.ts';

function ok(condition) {
  if (!condition) throw Error('unavailable');
}
const jobPattern = /^patch:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function issue(folder, area, source, artifact, slot) {
  const job = source.agent;
  ok(jobPattern.test(artifact.id) && artifact.id === 'patch:' + job && artifact.metadata.agentId === job);
  ok(artifact.path === join(area, 'agent-' + job + '.patch') && artifact.kind === 'patch');
  ok(source.revision === artifact.revision && source.status === 'completed');
  const ticket = { source, artifact, version: stamp(area, 'agent-' + job + '.patch') };
  const file = 'entry-' + slot;
  const bytes = Buffer.from(JSON.stringify(ticket));
  writeFileSync(join(folder, file), bytes, { flag: 'wx', mode: 0o600 });
  return { file, checksum: digest(bytes), source, path: artifact.path, bytes: bytes.length };
}
export const cost = () => ({ lookups: 0, loads: 0, proof: 0, bodies: 0 });

// An independent per-session authorization is mandatory; the binding supplies no privilege.
// Load one ticket per explicit reference. The fixture separately carries a trusted approval list.
export function scope({ folder, area, session, current, permits, stats }) {
  const accepted = [];
  function allowed(item) {
    const rights = current();
    ok(rights && rights.active && rights.session === session && rights.project === item.source.project &&
      rights.revision === item.source.revision && rights.subject === 'fixture' && rights.receiver === 'env-k5/reader' &&
      rights.epoch === 1 && rights.works.includes(item.source.agent) && permits.includes(item));
  }
  function validate(lease) {
    const { item, mark, ticket: { artifact, version, source } } = lease;
    allowed(item);
    ok(stamp(folder, item.file) === mark);
    for (const key of ['agent', 'project', 'revision', 'trace', 'span', 'status', 'root', 'worker']) {
      ok(source[key] && item.source[key] === source[key]);
    }
    const name = 'agent-' + source.agent + '.patch';
    ok(source.status === 'completed' && artifact.id === 'patch:' + source.agent &&
      artifact.metadata.agentId === source.agent && artifact.revision === source.revision &&
      artifact.kind === 'patch' && isProviderAllowed(artifact.allowedProviders, 'env-k5') &&
      artifact.path === item.path && item.path === join(area, name) && stamp(area, name) === version);
    stats.proof++;
  }
  const secure = fn => {
    try { return fn(); } catch { throw Error('unavailable'); }
  };
  return {
    resolve(ref, target) {
      return secure(() => {
        ok(target.id === 'env-k5/reader' && target.provider === 'env-k5');
        const matches = permits.filter(p => {
          const id = 'patch:' + p.source.agent;
          return ref === id || ref === 'artifact:' + id || ref === p.path;
        });
        ok(matches.length === 1);
        const [item] = matches;
        allowed(item);
        const mark = stamp(folder, item.file);
        const bytes = readFileSync(join(folder, item.file));
        stats.loads++;
        ok(digest(bytes) === item.checksum);
        const lease = { item, mark, ticket: JSON.parse(bytes) };
        validate(lease);
        accepted.push(lease);
        // P keeps the original literal representation. The host still runs its provider check on E/I.
        return ref === item.path ? undefined : structuredClone(lease.ticket.artifact);
      });
    },
    check() {
      secure(() => accepted.forEach(validate));
    },
    result(path, text) {
      secure(() => {
        accepted.forEach(validate);
        const lease = accepted.find(e => e.item.path === path);
        ok(lease && digest(text) === lease.ticket.artifact.hash &&
          Buffer.byteLength(text) === lease.ticket.artifact.byteLength);
        stats.bodies++;
      });
    },
  };
}

export function lookup(store, ref, target, request) {
  const { arm, stats, guard } = request;
  stats.lookups++;
  if (arm === 'N') return store?.getArtifact(ref);
  if (arm === 'S') {
    const plain = ref.startsWith('artifact:') ? ref.slice(9) : '';
    return store?.getArtifact(jobPattern.test(plain) ? plain : ref);
  }
  ok(arm === 'B');
  const bound = guard.resolve(ref, target);
  const native = store?.getArtifact(ref);
  if (native) ok(bound && JSON.stringify(bound) === JSON.stringify(native));
  return bound;
}
