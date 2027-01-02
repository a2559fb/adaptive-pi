// Start strictly sequential fresh Node processes with the sandbox's same permissions and synthetic HOME.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exercise } from './k6-batch.mjs';
import { controls } from './k6-controls.mjs';
import { save } from './k5-script.mjs';
import { join } from 'node:path';
import { cfg, projects } from './k6-fixture.mjs';

const root = process.cwd();
assert.ok(process.permission?.has('net') === false && process.env.HOME === root &&
  process.env.TMPDIR === root && process.env.PI_OFFLINE === '1');
save(join(root, 'controls.json'), controls(root));
for (const phase of cfg.phases) {
  const child = spawnSync(process.execPath, [...process.execArgv,
    fileURLToPath(new URL('./k6-host.mjs', import.meta.url)), phase], { encoding: 'utf8', timeout: 35000 });
  if (child.error || child.status !== 0 || child.stdout.trim() !== String(projects.length)) {
    const line = child.stderr?.split('\n').find(s => /k6-\w+\.mjs:\d+/.test(s));
    console.error('K6 incomplete', phase, child.status, line?.match(/k6-\w+\.mjs:\d+/)?.[0]);
    process.exit(1);
  }
}
for (const n of cfg.scale) exercise(root, n);
console.log(projects.length + cfg.scale.length);
