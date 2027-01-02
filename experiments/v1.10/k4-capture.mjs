// A read-only observer for one immutable, explicitly authorized synthetic text tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const raw = readFileSync(new URL('./k4-cases.json', import.meta.url));
assert.equal(digest(raw), 'bc18efa27326d0afaebb848cc7710a99b1fde0435842e31357dfb6a4f90d53a1');
export const { base, cases } = JSON.parse(raw);

function git(cwd, args, exit = 0) {
  const result = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], { cwd, stdio: 'pipe' });
  assert.equal(result.status, exit, 'unexpected local Git status');
  return result.stdout;
}
const paths = b => b.length ? b.toString().split('\0').slice(0, -1).sort() : [];

function regular(path) {
  const s = lstatSync(path);
  assert.ok(s.isFile() && s.nlink === 1 && realpathSync(path) === path);
  return readFileSync(path);
}

export function snapshot(root, expected, parent = false) {
  assert.equal(realpathSync(root), root);
  const actual = {};
  function visit(prefix) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (name === '.git' || (parent && name === '.adaptive-pi')) continue;
      if (entry.isDirectory()) {
        assert.ok(Object.keys(expected).some(k => k.startsWith(name + '/')));
        visit(name + '/');
      } else {
        assert.ok(Object.hasOwn(expected, name) && entry.isFile());
        const bytes = regular(join(root, name));
        assert.ok(bytes.equals(Buffer.from(expected[name])), 'unexpected file bytes');
        actual[name] = { bytes: bytes.length, hash: digest(bytes) };
      }
    }
  }
  visit('');
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  return actual;
}

function storage(cwd, project) {
  const common = join(project, '.git');
  const index = resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'index']).toString().trimEnd());
  assert.ok(index.startsWith(join(common, 'worktrees') + '/'));
  const root = join(common, 'objects');
  const objects = readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    return [name, lstatSync(path).isDirectory() ? null : digest(regular(path))];
  });
  return { objects, child: digest(regular(index)), parent: digest(regular(join(common, 'index'))) };
}

// No git add, temporary index, stored blobs or changes to the real capture implementation.
export function observe(cwd, project, revision, fixture) {
  const expected = { ...base, ...fixture.writes };
  const before = snapshot(cwd, expected);
  const parent = snapshot(project, base, true);
  const prior = storage(cwd, project);
  assert.equal(git(cwd, ['rev-parse', 'HEAD']).toString().trimEnd(), revision);
  const tracked = paths(git(cwd, ['diff', '--name-only', '--no-renames', '-z', revision, '--']));
  const added = paths(git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']));
  const changed = Object.keys(fixture.writes).filter(k => base[k] !== fixture.writes[k]);
  assert.deepEqual(tracked, changed.filter(k => Object.hasOwn(base, k)).sort());
  assert.deepEqual(added, changed.filter(k => !Object.hasOwn(base, k)).sort());
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
  const pieces = [git(cwd, ['diff', ...flags, revision, '--'])];
  for (const name of added) pieces.push(git(cwd, ['diff', '--no-index', ...flags, '--', '/dev/null', name], 1));
  assert.deepEqual(snapshot(cwd, expected), before);
  assert.deepEqual(snapshot(project, base, true), parent);
  assert.deepEqual(storage(cwd, project), prior);
  const g = Buffer.concat(pieces);
  assert.ok(g.equals(Buffer.from(g.toString())));
  return { before, tracked, added, g: g.toString(), stable: true };
}

// Offline classification of the existing reply. A path or matching bytes alone never grant access.
export function classify(scope, grant, view, row, getBytes) {
  const invalid = () => !grant || !row || !view || !row.meta ||
    grant !== scope.grant || !grant.active || grant.actor !== scope.actor || grant.project !== scope.project ||
    grant.revision !== scope.revision || grant.job !== scope.job || grant.path !== scope.path ||
    view.agentId !== scope.job || view.status !== 'completed' || view.resourceId !== scope.resource ||
    !same(view.evidence, ['artifact:patch:' + scope.job]) || row.id !== 'patch:' + scope.job || row.kind !== 'patch' ||
    row.project_id !== scope.project || row.path !== scope.path || row.revision !== scope.revision ||
    row.hash !== scope.hash || row.byte_length !== scope.bytes || !same(row.meta, scope.meta);
  if (invalid()) return;
  const { agentId, modifiedFiles, untrackedFiles } = row.meta;
  const changes = [...modifiedFiles, ...untrackedFiles];
  const mismatch = () => agentId !== scope.job || !same(view.artifacts, [...changes, scope.path]);
  if (mismatch()) return;
  const file = getBytes();
  if (invalid() || mismatch() || file.length !== scope.bytes || digest(file) !== scope.hash) return;
  return { ...view, artifacts: [scope.path], worktreeChanges: changes };
}

export function roles(scope, view, row, bytes) {
  const { grant } = scope;
  const fresh = () => classify(scope, grant, view, row, () => bytes);
  const typed = fresh();
  assert.ok(typed);
  let reads = 0, deniedBeforeRead = 0, deniedBeforeReturn = 0;
  const reject = result => { assert.equal(result, undefined); deniedBeforeRead++; };
  const forbidden = () => { reads++; return bytes; };
  for (const field of ['active', 'project', 'actor', 'revision', 'path', 'job']) {
    const value = grant[field];
    grant[field] = field === 'active' ? false : 'changed';
    reject(classify(scope, grant, view, row, forbidden));
    grant[field] = value;
  }
  reject(classify(scope, { ...grant }, view, row, forbidden));
  for (const field of ['id', 'kind', 'project_id', 'path', 'revision', 'hash', 'byte_length', 'meta']) {
    reject(classify(scope, grant, view, { ...row, [field]: null }, forbidden));
  }
  for (const field of ['agentId', 'resourceId', 'status', 'evidence', 'artifacts']) {
    reject(classify(scope, grant, { ...view, [field]: null }, row, forbidden));
  }
  assert.equal(reads, 0);
  const altered = Buffer.from(bytes);
  altered[0] ^= 1;
  assert.equal(classify(scope, grant, view, row, () => altered), undefined);
  deniedBeforeReturn++;
  for (const field of ['active', 'project', 'actor', 'revision', 'path', 'job']) {
    const value = grant[field];
    assert.equal(classify(scope, grant, view, row, () => {
      grant[field] = field === 'active' ? false : 'changed';
      return bytes;
    }), undefined);
    deniedBeforeReturn++;
    grant[field] = value;
  }
  assert.deepEqual(fresh(), typed);
  const size = obj => Buffer.byteLength(JSON.stringify(obj));
  return {
    deniedBeforeRead, deniedBeforeReturn,
    inspectDelta: size(typed) - size(view), waitDelta: size([typed]) - size([view])
  };
}
