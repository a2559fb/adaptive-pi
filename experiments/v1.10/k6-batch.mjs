// A directory-local, short-lived index for one authorized batch. Only synthetic Git repositories.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createIsolatedWorktree } from '../../src/runtime/worktree.ts';
import { digest, snapshot } from './k4-capture.mjs';
import { generate, grant } from './k5-capture.mjs';
import { base, cfg, init } from './k6-fixture.mjs';

const flags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
function run(cwd, args, env = process.env) {
  const out = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], { cwd, env, stdio: 'pipe' });
  assert.ok(!out.error && out.status === 0, 'batch Git failed');
  return out.stdout;
}
function names(buffer) {
  if (!buffer.length) return [];
  assert.equal(buffer.at(-1), 0);
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(buffer).split('\0').slice(0, -1);
}
function inventory(folder) {
  return readdirSync(folder, { recursive: true }).sort().flatMap(name => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) return [];
    assert.ok(stat.isFile() && stat.nlink === 1);
    return [[name, stat.size, digest(readFileSync(path))]];
  });
}
const measure = () => ({ git: 0, peakFiles: 0, peakBytes: 0 });
export function batch(tree, check, tmp, stats, afterAdd = () => {}) {
  const { worktreePath: cwd, baseRevision, repoRoot } = tree;
  const scope = check(tree);
  assert.ok(scope.length);
  const git = (args, env) => {
    stats.git++;
    return run(cwd, args, env);
  };
  const modifiedFiles = names(git(['diff', ...flags, '--name-only', '-z', baseRevision, '--', ...scope]));
  const untrackedFiles = names(git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope]));
  const changed = [...modifiedFiles, ...untrackedFiles];
  assert.ok(changed.every(file => scope.includes(file)) && new Set(changed).size === changed.length);
  const pieces = [];
  if (modifiedFiles.length) pieces.push(git(['diff', ...flags, baseRevision, '--', ...modifiedFiles]));
  if (untrackedFiles.length) {
    const temp = mkdtempSync(join(tmp, 'index-'));
    try {
      const objects = join(temp, 'objects');
      mkdirSync(objects);
      const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index'), GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repoRoot, '.git', 'objects') };
      function stage(args) {
        const result = git(args, env);
        const files = inventory(temp);
        stats.peakFiles = Math.max(files.length, stats.peakFiles);
        stats.peakBytes = Math.max(stats.peakBytes, files.reduce((sum, [, size]) => sum + size, 0));
        return result;
      }
      stage(['read-tree', baseRevision]);
      stage(['add', '--intent-to-add', '--', ...untrackedFiles]);
      afterAdd();
      check(tree);
      pieces.push(stage(['diff', ...flags, '--ita-invisible-in-index', baseRevision, '--', ...untrackedFiles]));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const patch = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(pieces));
  assert.equal(!!patch, !!changed.length);
  check(tree);
  return { baseRevision, modifiedFiles, untrackedFiles, patch, hasChanges: !!changed.length };
}

function profile(tree, files) {
  const { worktreePath, repoRoot, agentId } = tree;
  const dot = join(repoRoot, '.git');
  const index = (...parts) => digest(readFileSync(join(dot, ...parts, 'index')));
  return {
    parent: snapshot(repoRoot, base, true), child: snapshot(worktreePath, files),
    parentIndex: index(), childIndex: index('worktrees', agentId), objects: inventory(join(dot, 'objects')),
  };
}
export function exercise(root, n) {
  assert.ok(process.permission?.has('net') === false && root === process.env.HOME &&
    root === process.cwd() && cfg.scale.includes(n));
  const folder = join(root, 'scale-' + n);
  const project = join(folder, 'project'), tmp = join(folder, 'private');
  const revision = init(project);
  mkdirSync(tmp);
  const tree = createIsolatedWorktree(project, 'group');
  assert.equal(tree.baseRevision, revision);
  const [path, text] = cfg.tracked;
  const edits = { [path]: text };
  for (let j = 0; j < n; j++) edits[cfg.names[j] ?? 'extra/f' + j + '.txt'] = cfg.values[j % cfg.values.length];
  try {
    for (const [name, value] of Object.entries(edits)) {
      const item = join(tree.worktreePath, name);
      mkdirSync(dirname(item), { recursive: true });
      writeFileSync(item, value, { flag: name === path ? 'w' : 'wx' });
    }
    const files = { ...base, ...edits };
    const prior = profile(tree, files);
    let live = true;
    const verify = grant(tree, Object.keys(files), () => live);
    const stable = () => {
      assert.deepEqual(profile(tree, files), prior);
      assert.deepEqual(readdirSync(tmp), []);
    };
    const G = measure(), T = measure();
    const single = generate(tree, verify, G, () => {});
    stable();
    const many = batch(tree, verify, tmp, T);
    stable();
    const rejected = [];
    if (n === 4) for (const mode of ['failure', 'revoked']) {
      live = true;
      const stats = measure();
      let reached = false;
      assert.throws(() => batch(tree, verify, tmp, stats, () => {
        reached = true;
        if (mode === 'failure') throw new Error('planned');
        live = false;
      }), { message: mode === 'failure' ? 'planned' : 'capture unavailable' });
      assert.ok(reached);
      stable();
      rejected.push([mode, stats.git]);
    }
    const out = { n, G, T, single, many, rejected, before: prior.child, stable: true };
    writeFileSync(join(folder, 'scale.json'), JSON.stringify(out), { flag: 'wx' });
  } finally { tree.cleanup(); }
  assert.ok(!existsSync(tree.worktreePath));
}

