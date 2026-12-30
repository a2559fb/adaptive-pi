import assert from 'node:assert/strict';
import { call, json, empty, idleView, idle, fullPatch, word, note } from './env0-probes.mjs';

// Positive glob selection is explicit. Neither this control nor the Pi grep reads runtime logs.
const glob = '*.{txt,patch}';
function matches(text) {
  assert.ok(text.includes(`${word} file`), 'positive file control missing');
  return { patch: fullPatch(text), note: text.includes(`${word} note`) };
}
function* originalTools(refs) {
  const common = `--no-config -nF -g '${glob}' ${word} .`;
  const ordinary = matches(yield* call('bash', { command: `rg ${common}` }));
  const hidden = matches(yield* call('bash', { command: `rg --hidden ${common}` }));
  const { hits } = yield* json('memory_search', { query: word });
  const notes = hits.filter(h => h.kind === 'semantic');
  assert.equal(notes.length, 1);
  const { record } = yield* json('memory_read', { id: notes[0].id });
  const direct = yield* call('read', { path: refs.path });
  return { ordinary, hidden, note_by_id: record.id === refs.id && record.content === note,
    patch_by_path: fullPatch(direct) };
}
function* extraTools() {
  const entries = yield* call('ls', { path: '.' });
  const grep = matches(yield* call('grep', { pattern: word, path: '.', literal: true, glob }));
  return { ls_shows_runtime_directory: entries.includes('.adaptive-pi'), grep };
}

export async function checkAlternatives(run, primary, refs, addIgnoreRule) {
  const { H, P } = primary.declared;
  const idleGrid = [];
  const again = (program, options = {}) => run('P', idle, program, undefined, options);
  for (const memory of ['off', 'full']) {
    for (const compute of ['off', 'compact', 'full']) {
      const { first } = await again(empty(), { memory, compute });
      assert.ok(!idleView(first).prior_content_present);
      const expected = P.filter(t => H.includes(t) || (t.startsWith('memory_') ? memory !== 'off' : compute !== 'off'));
      assert.deepEqual(first.tools, expected);
      if (memory === 'full' && compute === 'full') assert.deepEqual(first.bytes, primary.idle.P.bytes);
      idleGrid.push({ memory, compute, tools: first.tools.length, bytes: first.bytes });
    }
  }
  const quiet = await again(empty(), { prompt: 'off' });
  assert.deepEqual(quiet.first.tools, P);
  const search = {};
  let extra;
  for (const rule of ['default', 'ignored']) {
    if (rule === 'ignored') addIgnoreRule();
    const p = await again(originalTools(refs));
    const g = await again(extraTools(), { extraTools: true });
    assert.deepEqual(p.first.tools, P);
    assert.deepEqual([...g.first.tools].sort(), [...P, 'ls', 'find', 'grep'].sort());
    assert.deepEqual(idleView(p.first), primary.idle.P_after);
    if (extra) assert.deepEqual(idleView(g.first), extra);
    extra = idleView(g.first);
    search[rule] = { ...p.result, ...g.result };
  }
  return { idle_grid: idleGrid, prompt_off: idleView(quiet.first), extra_builtins: extra, search };
}
