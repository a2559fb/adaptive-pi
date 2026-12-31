// Independent shadow accounts, never connected to a live budget or action guard.
// The fixture has a single controller and serial agent turns. Neither fact is
// inferred from the contents of a reply. No route script or transport log here.
import assert from 'node:assert/strict';
import { RootMeter } from '../../src/runtime/root-meter.ts';
import { TaskEnvelopeTracker } from '../../src/runtime/task-envelope.ts';
import { hasMeteredTokens, normalizeUsage } from '../../src/telemetry/usage.ts';
import { resourceId } from '../../src/resources/registry.ts';

export const key = model => resourceId(model.provider, model.id);
export function books(taskId, selected) {
  const control = { taskId, activeControllerId: selected, controlVersion: 1,
    inTransition: false, recoveryCount: 0, recoveryLimit: 1, updatedAt: 0 };
  const records = { E: [] };
  const accounts = ['S', 'H', 'D'].map(arm => {
    const env = new TaskEnvelopeTracker({ taskId, startedAt: 0, limits: { maxConcurrency: 1 } });
    const meter = new RootMeter(env);
    const rows = records[arm] = [];
    const close = reason => {
      const event = meter.interrupt(taskId, reason);
      if (event) Object.assign(rows.at(-1), { event, after: env.snapshot() });
    };
    return { arm, meter, close,
      begin(id) {
        close('retry');
        meter.begin(id, control);
        rows.push({ id, span: meter.spanId, admitted: env.snapshot() });
      },
      finish(id, status, usage) {
        if (!meter.spanId) return;
        const result = meter.finish(id, control, usage);
        if (!result) return;
        const event = { resourceId: id, status, ...result };
        Object.assign(rows.at(-1), { event, after: env.snapshot() });
      },
    };
  });
  let resolved, open = false;
  return {
    prepare(model) {
      assert.equal(resolved, undefined);
      resolved = key(model);
    },
    headers(entry, last) {
      assert.equal(entry, selected);
      assert.ok(resolved);
      const ids = { S: entry, H: last ?? entry, D: resolved };
      for (const a of accounts) a.begin(ids[a.arm]);
      resolved = undefined;
      open = true;
    },
    stream({ provider, model, api, data }) {
      for (const { meter } of accounts) meter.observeStream(resourceId(provider, model), api, data);
    },
    reply(msg) {
      if (!open) return;
      open = false;
      const status = msg.stopReason === 'aborted' ? 'cancelled' : msg.stopReason === 'error' ? 'failed' : 'completed';
      const id = resourceId(msg.provider, msg.model);
      const usage = normalizeUsage(msg.usage, msg.durationMs);
      for (const a of accounts) a.finish(id, status, usage);
      records.E.push({ resourceId: id, status, ...(hasMeteredTokens(usage) ? { usage } : {}) });
    },
    close(reason) {
      for (const a of accounts) a.close(reason);
      open = false;
    },
    result() {
      assert.ok(!resolved && !open && accounts.every(a => !a.meter.spanId));
      return { control, records };
    },
  };
}
