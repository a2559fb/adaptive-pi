// Internal offline producer. The consumer is a new process with neither Git nor the original workspace.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWriteTool } from '@earendil-works/pi-coding-agent';
import { ArtifactStore } from '../../src/context/context-pack.ts';
import { createIsolatedWorktree } from '../../src/runtime/worktree.ts';
import { snapshot, digest } from './k4-capture.mjs';
import { generate, grant } from './k5-capture.mjs';
import { save } from './k5-script.mjs';
import { base, init } from './k6-fixture.mjs';

const root = process.cwd();
assert.ok(process.permission?.has('net') === false && root === process.env.HOME &&
  root === process.env.TMPDIR && process.env.GIT_CONFIG_GLOBAL === '/dev/null');
const raw = readFileSync(new URL('./k7-cases.json', import.meta.url));
assert.equal(digest(raw), '0aed2330317e042b12eaceb678b9da0bb010ecbb9b519779e7ca4bf080da99fa');
const { cases } = JSON.parse(raw);
for (const [p, { previous: { name, csv } }] of cases.entries()) {
  const folder = join(root, 'job-' + p), project = join(folder, 'project');
  mkdirSync(folder);
  const revision = init(project);
  const tree = createIsolatedWorktree(project, 'prepared');
  const area = join(folder, 'outputs');
  try {
    assert.ok(/^[a-z0-9]+[.]csv$/.test(name) && revision === tree.baseRevision);
    const writer = createWriteTool(tree.worktreePath);
    await writer.execute('make', { path: name, content: csv }, new AbortController().signal);
    const files = { ...base, [name]: csv };
    const before = snapshot(tree.worktreePath, files);
    const stats = { git: 0 };
    const changes = generate(tree, grant(tree, Object.keys(files), () => true), stats, () => {});
    assert.deepEqual(changes.modifiedFiles, []);
    assert.deepEqual(changes.untrackedFiles, [name]);
    const ref = new ArtifactStore(area).writeTextArtifact({
      kind: 'patch', filename: name.replace('.csv', '.patch'), content: changes.patch, revision
    });
    assert.equal(readFileSync(ref.path, 'utf8'), changes.patch);
    assert.deepEqual(snapshot(tree.worktreePath, files), before);
    save(join(folder, 'witness.json'), { revision, before, stats, bytes: ref.byteLength, hash: ref.hash });
  } finally { tree.cleanup(); }
  assert.deepEqual(readdirSync(join(project, '.adaptive-pi', 'worktrees')), []);
  snapshot(project, base, true);
}
console.log(cases.length);
