// A separate, uninstrumented SDK session. No imports from I3's host or view adapters.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function launch() {
  const repo = resolve(import.meta.dirname, '../..');
  const bytes = path => readFileSync(join(repo, path));
  const sha = path => createHash('sha256').update(bytes(path)).digest('hex');
  const plan = 'docs/v1.10-env-i3-controls.md';
  const packet = 'experiments/data/v1.10/i3.json';
  const hashes = Object.fromEntries([plan, packet, 'experiments/v1.10/audit_i3_controls.mjs'].map(path => [path, sha(path)]));
  assert.equal(hashes[plan], 'aa91b40eca6a9e9e2c751fe5081f6741d3fa5a5d6e127ef177bca4f6801dde3a');
  assert.equal(hashes[packet], '66002839e5939fd7003dafbe868632fe1bd88492e68e527d2cebf888247e0abe');
  const { reference } = JSON.parse(bytes(packet));
  const root = mkdtempSync(join(tmpdir(), 'i3-blackbox-'));
  try {
    const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', PI_OFFLINE: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('diff', '--quiet', reference, '--', 'package.json', 'package-lock.json', 'src');
    assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
    for (const pkg of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
      assert.equal(JSON.parse(bytes(`node_modules/@earendil-works/${pkg}/package.json`)).version, '1.10.0');
    }
    const allowed = [root, import.meta.filename, join(repo, 'package.json'), join(repo, 'src'), join(repo, 'node_modules'),
      '/usr/bin', '/bin', '/dev/null'];
    for (let dir = dirname(root); ; dir = dirname(dir)) {
      for (const name of ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
        const path = join(dir, name);
        assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, 'choose a clean TMPDIR');
        allowed.push(path);
      }
      if (dir === dirname(dir)) break;
    }
    const rows = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--permission', '--allow-child-process',
      ...allowed.map(p => '--allow-fs-read=' + p), '--allow-fs-write=' + root, import.meta.filename, '--local'],
    { cwd: root, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'inherit'] }));
    const replicated = rows.length === 8 && rows.every(r => {
      const on = Number(r.telemetry_index);
      return r.delta === r.gap * on && r.frames === 3 + r.gap && r.actions === r.receipts &&
        r.actions === 3 + Math.max(r.gap - 1, 0) && r.root_events === r.frames * on &&
        r.memory_events === r.actions * on && r.root_observations === r.root_events && r.other_observations === 0;
    });
    console.log(JSON.stringify({ study: 'ENV-I3-controls', reference, hashes, model_requests: 0, rows, replicated }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function local() {
  assert.equal(process.permission?.has('net'), false);
  const root = process.cwd();
  assert.equal(root, process.env.HOME);
  assert.equal(root, process.env.TMPDIR);
  assert.equal(process.env.PI_OFFLINE, '1');
  assert.ok(!Object.keys(process.env).some(k => k.startsWith('ADAPTIVE_PI_')));
  const { DatabaseSync } = await import('node:sqlite');
  const { createAgentSession, ModelRuntime, SessionManager, DefaultResourceLoader, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const { createAssistantMessageEventStream, withoutInitialSystemMessage, getCurrentTools, getCurrentSystemPrompt } =
    await import('@earendil-works/pi-ai');
  const { default: extension } = await import('../../src/extension.ts');
  const query = 'mossyriver', content = 'ordinary fixture context\n'.repeat(42) + query;
  function* schedule(gap) {
    const [saved] = yield [['memory_write', { kind: 'semantic', content }]];
    const search = ['memory_search', { query }];
    let first, second;
    if (gap === 0) [first, second] = yield [search, search];
    else {
      [first] = yield [search];
      for (let n = 1; n < gap; n++) {
        const [read] = yield [['memory_read', { id: first.hits[0].id }]];
        assert.equal(read.record.content, content);
        assert.equal(read.record.id, saved.id);
      }
      [second] = yield [search];
    }
    assert.equal(first.hits.length, 1);
    assert.equal(first.hits[0].id, saved.id);
    assert.ok(!first.hits[0].snippet.includes(query));
    assert.deepEqual(first.hits, second.hits);
    const rev = p => Number(/^rev-(\d+)$/.exec(p.diagnostics.indexRevision)[1]);
    return rev(second) - rev(first);
  }
  let run;
  const provider = 'envfixture', api = 'envfixture-script';
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
  const faults = [];
  function streamSimple(model, ctx, options) {
    const stream = createAssistantMessageEventStream();
    const base = { role: 'assistant', api, provider, model: model.id, timestamp: Date.now(), content: [], usage, stopReason: 'stop' };
    (async () => {
      assert.equal(model.provider, provider);
      const payload = { system: getCurrentSystemPrompt(ctx.messages), tools: getCurrentTools(ctx.messages),
        messages: withoutInitialSystemMessage(ctx.messages) };
      const visible = await options?.onPayload?.(payload, model) ?? payload;
      const answers = run.pending.map(a => {
        const result = visible.messages.filter(m => m.role === 'toolResult' && m.toolCallId === a.id);
        assert.equal(result.length, 1);
        assert.equal(result[0].toolName, a.name);
        assert.ok(!result[0].isError && result[0].content.length === 1 && result[0].content[0].type === 'text');
        run.receipts++;
        return JSON.parse(result[0].content[0].text);
      });
      const step = run.program.next(answers);
      run.frames++;
      const reason = step.done ? 'stop' : 'toolUse';
      if (step.done) run.delta = step.value;
      else run.pending = step.value.map(([name, args]) => {
        assert.ok(visible.tools.some(t => t.name === name));
        return { type: 'toolCall', id: `step${++run.actions}`, name, arguments: args };
      });
      await options?.onResponse?.({ status: 200, headers: {} }, model);
      stream.push({ type: 'start', partial: base });
      stream.push({ type: 'done', reason, message: { ...base, stopReason: reason,
        content: step.done ? [{ type: 'text', text: 'complete' }] : run.pending } });
      stream.end();
    })().catch(error => {
      faults.push(error);
      stream.push({ type: 'error', reason: 'error', error: { ...base, stopReason: 'error', errorMessage: 'script failed' } });
      stream.end();
    });
    return stream;
  }
  const agentDir = join(root, 'agent');
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'empty.json'), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider(provider, { api, apiKey: 'fixture-only', baseUrl: 'https://example.invalid', streamSimple,
    models: [{ id: 'root', name: 'root', input: ['text'], reasoning: false, contextWindow: 256000, maxTokens: 8192, cost }] });
  const results = [];
  for (const index of [true, false]) {
    if (!index) process.env.ADAPTIVE_PI_TELEMETRY_INDEX = '0';
    for (let gap = 0; gap <= 3; gap++) {
      const cwd = join(root, `case-${results.length}`);
      mkdirSync(cwd);
      execFileSync('git', ['init', '-q'], { cwd });
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
      const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
        noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extension] });
      await resourceLoader.reload();
      run = { program: schedule(gap), frames: 0, actions: 0, receipts: 0, pending: [] };
      const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
        sessionManager: SessionManager.create(cwd, join(root, 'sessions', String(results.length))),
        model: modelRuntime.getModel(provider, 'root') });
      try {
        await session.bindExtensions({ mode: 'print', onError: e => faults.push(new Error(e.error)) });
        await session.prompt('Continue the task.');
        if (faults.length) throw faults[0];
        assert.equal(session.getLastAssistantText(), 'complete');
      } finally {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        session.dispose();
      }
      const db = new DatabaseSync(join(cwd, '.adaptive-pi', 'memory.sqlite'), { readOnly: true });
      try {
        const count = clause => db.prepare('SELECT count(*) AS n FROM ' + clause).get().n;
        const root_observations = count("memory_records WHERE kind='observation' AND json_extract(metadata_json,'$.type')='root_inference'");
        const { frames, actions, receipts, delta } = run;
        results.push({ telemetry_index: index, gap, frames, actions, receipts, delta,
          root_events: count("event_index WHERE type='root_inference'"),
          memory_events: count("event_index WHERE type GLOB 'memory_*'"), root_observations,
          other_observations: count("memory_records WHERE kind='observation'") - root_observations });
      } finally { db.close(); }
    }
  }
  console.log(JSON.stringify(results));
}
if (process.argv[2] === '--local') await local();
else launch();
