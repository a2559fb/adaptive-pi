import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generate, grant, once, stamp } from './k5-capture.mjs';
import { schedule } from './k5-script.mjs';

function fixture(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'k5-guard-'));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const worktreePath = join(repoRoot, 'work');
  const dir = join(repoRoot, '.git', 'worktrees', 'fixture');
  const tree = { worktreePath, repoRoot, agentId: 'fixture', baseRevision: 'v1' };
  mkdirSync(dir, { recursive: true });
  mkdirSync(worktreePath);
  writeFileSync(join(worktreePath, '.git'), 'gitdir: ' + dir + '\n');
  writeFileSync(join(dir, 'HEAD'), 'v1\n');
  const file = join(worktreePath, 'data');
  writeFileSync(file, 'x');
  const rights = { valid: true };
  return { tree, file, dir, rights, check: grant(tree, ['data'], () => rights.valid) };
}

test('K5 rejects other work, versions and revoked grants before any diff', t => {
  const { tree, check, rights, dir } = fixture(t);
  const stats = { git: 0 };
  const reject = x => assert.throws(() => generate(x, check, stats, () => {}, () => assert.fail('Git touched')));
  for (const name of Object.keys(tree)) reject({ ...tree, [name]: 'other' });
  rights.valid = false;
  reject(tree);
  rights.valid = true;
  writeFileSync(join(dir, 'HEAD'), 'v2\n');
  reject(tree);
  assert.equal(stats.git, 0);
});

test('K5 excludes path escapes and file or directory aliases', t => {
  const { file, tree: { worktreePath } } = fixture(t);
  symlinkSync(file, join(worktreePath, 'link'));
  symlinkSync(worktreePath, join(worktreePath, 'alias'));
  for (const name of ['', '/x', '../data', '.git', './data', 'link', 'alias/data']) {
    assert.throws(() => stamp(worktreePath, name));
  }
  linkSync(file, join(worktreePath, 'copy'));
  assert.throws(() => stamp(worktreePath, 'data'));
  assert.throws(() => stamp(worktreePath, 'copy'));
});

test('K5 unexpected Git label never becomes a file read', t => {
  const { tree, check } = fixture(t);
  for (const label of ['other\0', 'directory/\0', 'data\0data\0', 'data']) {
    const stats = { git: 0 };
    assert.throws(() => generate(tree, check, stats, () => {}, (_, args) => {
      assert.ok(args.includes('-z'));
      return Buffer.from(args[0] === 'diff' ? '' : label);
    }));
    assert.equal(stats.git, 2);
  }
});

test('K5 publication rechecks permission and file version; an unwind retry cannot publish', t => {
  for (const change of ['deny', 'write', 'failure']) {
    const { tree, check, rights, file } = fixture(t);
    const stats = { git: 0 };
    let attempts = 0;
    const request = once(() => generate(tree, check, stats, () => {
      attempts++;
      if (change === 'deny') rights.valid = false;
      if (change === 'write') writeFileSync(file, 'changed');
      if (change === 'failure') throw new Error('not for release');
    }, (_, args) => Buffer.from(args[0] === 'ls-files' ? 'data\0' : args.includes('-z') ? '' : 'synthetic\n')));
    assert.throws(request, { message: 'capture unavailable' });
    rights.valid = true;
    assert.throws(request, { message: 'capture unavailable' });
    assert.equal(attempts, 1);
    assert.equal(stats.git, 3);
  }
});

const saved = () => JSON.parse(readFileSync(new URL('../data/v1.10/k5.json', import.meta.url)));

test('K5 keeps the entire locked schedule, including failures, stops and idle controls', () => {
  const { rows, summary } = saved();
  const identity = ({ id, arm, layout }) => [id, arm, layout];
  assert.deepEqual(rows.map(identity), schedule.map(identity));
  assert.equal(rows.length, 48);
  const sum = ns => ns.reduce((x, y) => x+y, 0);
  assert.equal(sum(rows.flatMap(r => r.frames)), summary.transports);
  assert.equal(sum(rows.map(r => r.toolCalls)), summary.toolCalls);
  assert.equal(summary.transports - summary.toolCalls, summary.roots + summary.isolated + summary.readonly);
  for (const r of rows) {
    if (r.id === 'idle') assert.equal(r.captures + r.claims + r.git, 0);
    if (['ignored', 'restore', 'revoke', 'fault', 'idle'].includes(r.id)) {
      assert.equal(r.patch, null);
      assert.deepEqual(r.labels, []);
      assert.deepEqual(r.results, {});
    }
    if (['cancel', 'timeout'].includes(r.id)) {
      assert.equal(r.status, r.id === 'cancel' ? 'cancelled' : 'timeout');
      assert.equal(r.unknown, 1);
      assert.equal(r.total, (r.claims - 1)*16);
    }
    if (r.status === 'failed') {
      assert.equal(r.captures, 2);
      assert.equal(r.rejected, 2);
      assert.equal(r.git, r.id === 'revoke' ? 0 : 3);
    }
  }
});

test('K5 distinguishes reading and applying, exact files and registry-dependent receivers', () => {
  const { rows, summary } = saved();
  for (const arm of 'NG') {
    const changes = rows.filter(r => r.arm === arm && r.patch);
    assert.equal(changes.length, 16);
    const totals = summary.paired[arm];
    for (const r of changes) {
      assert.deepEqual(r.results.disk, r.results.read);
      const result = r.results.disk;
      assert.equal(result.exact, !result.absent.length && !result.different.length);
      assert.equal(r.pages.length, r.id === 'pages' ? 2 : 1);
      if (r.id === 'refs') {
        assert.deepEqual(r.forms, ['evidence', 'expanded', 'path', 'evidence', 'id', 'path']);
        assert.equal(r.oldChecks, 2);
        assert.equal(r.readerReads, 3);
      }
    }
    assert.equal(totals.applied, changes.filter(r => r.results.disk.apply === 0).length);
    assert.equal(totals.disk, changes.filter(r => r.results.disk.exact).length);
    assert.equal(totals.disk, arm === 'N' ? 2 : 16);
  }
});
