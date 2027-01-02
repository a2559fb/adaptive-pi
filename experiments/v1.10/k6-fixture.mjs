import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from './k4-capture.mjs';
import { base } from './k5-script.mjs';

const bytes = readFileSync(new URL('./k6-cases.json', import.meta.url));
assert.equal(digest(bytes), 'e8b2b89288e4362158f2fbdb725f35c86ef5e3c25bb83259dfae15e5e4f4874f');
export const cfg = JSON.parse(bytes);
assert.deepEqual(cfg.base, base);
export { base };
export const projects = cfg.layouts.flatMap(layout => cfg.indexed.flatMap(indexed =>
  cfg.variants.map(arm => ({ layout, indexed, arm }))));

export function init(project) {
  mkdirSync(project, { recursive: true });
  const git = (...args) => execFileSync('git', args, {
    cwd: project, stdio: 'pipe', encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
  });
  git('init', '-q', '-b', 'main');
  for (const [name, value] of Object.entries(base)) {
    const path = join(project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, { flag: 'wx' });
  }
  git('add', '--', ...Object.keys(base));
  git('-c', 'user.email=fixture', '-c', 'user.name=script', 'commit', '-q', '-m', 'base');
  return git('rev-parse', 'HEAD').trimEnd();
}
