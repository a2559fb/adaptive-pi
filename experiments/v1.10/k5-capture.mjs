// Research-only capture at the existing synchronous boundary. No automatic reads of prior work.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { digest } from './k4-capture.mjs';

const denied = () => { throw new Error('capture unavailable'); };
const requireOK = ok => { if (!ok) denied(); };
const decode = bytes => new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
const paths = raw => {
  if (!raw.length) return [];
  requireOK(raw.at(-1) === 0);
  const all = decode(raw).split('\0').slice(0, -1);
  requireOK(all.length === new Set(all).size);
  return all;
};

// The scope is granted by the fixture host, not by filenames from Git. One writer, locked tiny repos.
export function stamp(root, name) {
  const parts = name.split('/');
  requireOK(parts.every(part => part && !['.', '..', '.git'].includes(part) && !/[\0\r\n]/.test(part)));
  requireOK(realpathSync(root) === root);
  let file = root;
  for (const component of parts.slice(0, -1)) {
    file = join(file, component);
    requireOK(lstatSync(file).isDirectory());
  }
  const stat = lstatSync(join(file, parts.at(-1)), { bigint: true });
  requireOK(stat.isFile() && stat.nlink === 1n && stat.size <= 65536n);
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

export function grant(tree, names, live) {
  const versions = new Map(names.map(name => [name, stamp(tree.worktreePath, name)]));
  const { agentId, worktreePath, repoRoot, baseRevision } = tree;
  const gitdir = join(repoRoot, '.git', 'worktrees', agentId);
  return function check(candidate) {
    requireOK(live() && candidate.agentId === agentId && candidate.worktreePath === worktreePath &&
      candidate.repoRoot === repoRoot && candidate.baseRevision === baseRevision);
    const link = join(worktreePath, '.git');
    const head = join(gitdir, 'HEAD');
    requireOK(realpathSync(link) === link && realpathSync(head) === head &&
      readFileSync(link, 'utf8') === `gitdir: ${gitdir}\n` && readFileSync(head, 'utf8') === baseRevision + '\n');
    for (const [name, version] of versions) requireOK(stamp(worktreePath, name) === version);
    return [...versions.keys()];
  };
}

function git(cwd, args, exit) {
  const result = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], { cwd, stdio: 'pipe' });
  requireOK(!result.error && result.status === exit);
  return result.stdout;
}

// Only grant-approved ordinary fixture names are admitted to Git. Never diff a directory.
export function generate(tree, check, stats, beforeReturn, execute = git) {
  const names = check(tree);
  requireOK(names.length > 0);
  const run = (args, exit = 0) => {
    stats.git++;
    return execute(tree.worktreePath, args, exit);
  };
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
  const modifiedFiles = paths(run(['diff', ...flags, '--name-only', '-z', tree.baseRevision, '--', ...names]));
  const untrackedFiles = paths(run(['ls-files', '--others', '--exclude-standard', '-z', '--', ...names]));
  const changed = [...modifiedFiles, ...untrackedFiles];
  requireOK(changed.every(name => names.includes(name)) && new Set(changed).size === changed.length);
  const pieces = [];
  if (modifiedFiles.length) pieces.push(run(['diff', ...flags, tree.baseRevision, '--', ...modifiedFiles]));
  for (const file of untrackedFiles) pieces.push(run(['diff', '--no-index', ...flags, '--', '/dev/null', file], 1));
  const patch = decode(Buffer.concat(pieces));
  requireOK(Boolean(patch) === Boolean(changed.length));
  beforeReturn();
  check(tree);
  return { baseRevision: tree.baseRevision, modifiedFiles, untrackedFiles, patch, hasChanges: !!changed.length };
}

// The executor can call capture again during error unwinding. A rejected capture stays rejected.
export function once(capture) {
  let attempted = false;
  return () => {
    if (attempted) denied();
    attempted = true;
    try { return capture(); } catch { denied(); }
  };
}

let current, native;
export function bind(job) {
  requireOK(!current);
  current = job;
}
export function release(job) {
  requireOK(current === job && !native);
  current = undefined;
}
function capture(tree, original) {
  const job = current;
  requireOK(job && job.seen === tree.agentId && job.revision === tree.baseRevision &&
    tree.repoRoot === job.project && tree.worktreePath === join(job.paths.worktreesRoot, job.seen));
  const s = job.stats;
  s.calls++;
  const start = performance.now();
  try {
    if (job.arm === 'N') {
      native = s;
      return original();
    }
    requireOK(job.arm === 'G');
    job.capture ??= once(() => generate(tree, job.check, s, () => {
      if (job.id === 'fault' && !job.fired) { job.fired = true; denied(); }
    }));
    return job.capture();
  } catch {
    s.rejected++;
    denied();
  } finally {
    native = undefined;
    s.micros += Math.round((performance.now() - start) * 1000);
  }
}

// Patch only this worker's in-memory module; deregister the load hook before the first session.
export async function loadExtension() {
  requireOK(process.permission?.has('net') === false && process.env.PI_OFFLINE === '1');
  const target = new URL('../../src/runtime/worktree.ts', import.meta.url).href;
  let hits = 0;
  requireOK(!Object.hasOwn(globalThis, '__k5Boundary'));
  Object.defineProperty(globalThis, '__k5Boundary', {
    value: Object.freeze({ capture, count: () => { if (native) native.git++; } }),
  });
  const hooks = registerHooks({ load(url, context, next) {
    const file = next(url, context);
    if (url !== target) return file;
    const original = Buffer.from(file.source);
    requireOK(++hits === 1 && digest(original) === '8aeb9b5795bf2f07f590210b350afb9f7210de790ae3a389e8faff517ae75659');
    const source = decode(original).replace('return execFileSync("git", args, {',
      'globalThis.__k5Boundary.count(); return execFileSync("git", args, {')
      .replace('    captureChanges,', `    captureChanges: () => globalThis.__k5Boundary.capture({
        agentId, repoRoot: info.repoRoot, worktreePath, baseRevision: info.revision }, captureChanges),`);
    requireOK(source.match(/__k5Boundary/g)?.length === 2);
    return { ...file, source };
  } });
  try {
    const { default: extension } = await import('../../src/extension.ts');
    requireOK(hits === 1);
    return extension;
  } finally {
    hooks.deregister();
  }
}
