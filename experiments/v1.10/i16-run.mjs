import { enforce, project, schedule } from './i16-project.mjs';
import { flight, maxMicroUsd } from './i16-flight.mjs';

// No credentials or transport defaults. Only sanitized events escape to append().
export async function run({ gate, protocol, sdk, model, authorize, append, transport, now }) {
  const start = now(), elapsed = () => Math.ceil(now()-start);
  const limit = gate ? 1 : 112;
  const cells = gate ? [{ p: protocol === 'native' ? 0 : 1, place: 'G', arm: 'S' }] : schedule();
  let requests = 0, micro = 0, index = -1, step = 0, phase = 'init';
  const emit = (event, fields = {}) => {
    append({ index, step, ms: elapsed(), event, ...fields });
    phase = event;
  };
  try {
    for (const cell of cells) {
      ++index;
      const begin = elapsed();
      const owner = Object.freeze({ ...cell, index, protocol });
      const prior = gate ? [[['history']]] : [];
      const context = project(cell, protocol, owner, authorize);
      for (step = 0; step < (gate ? 1 : 4); step++) {
        const t = elapsed();
        enforce(requests < limit && t+30000 <= (gate ? 32000 : 720000) && t+30000-begin <= 120000 &&
          micro+maxMicroUsd <= (gate ? maxMicroUsd : 350000));
        const signal = AbortSignal.timeout(30000);
        const channel = () => !signal.aborted && authorize(owner) && elapsed()-begin <= 120000 &&
          elapsed() <= (gate ? 32000 : 720000);
        emit('start', { ordinal: requests, cell });
        const action = await flight({ sdk, model, context, owner, prior, channel, signal,
          append: (event, fields) => {
            if (event === 'attempt') requests++;
            if (event === 'settled') micro += fields.micro;
            emit(event, fields);
          }, transport });
        enforce(channel());
        if (action.kind === 'protocol-rejection') {
          enforce(gate && protocol === 'native');
          emit('stop', { disposition: 'rejected', requests, micro });
          return 'rejected';
        }
        if (gate) enforce(action.kind === 'config'); // only the registered gate value is in its allowlist
        if (action.kind !== 'read' || step === 3) {
          emit('finish', { outcome: action.kind === 'read' ? 'exhausted' : action.kind });
          break;
        }
        const reads = action.batch.map(list => {
          const { bytes, objects } = context.read(owner, list);
          return { bytes, objects };
        });
        emit('reads', { reads });
        prior.push(action.batch);
      }
    }
    emit('stop', { disposition: 'complete', requests, micro });
    return 'complete';
  } catch {
    emit('stop', { disposition: 'hold', after: phase, requests, micro });
    return 'hold';
  }
}
