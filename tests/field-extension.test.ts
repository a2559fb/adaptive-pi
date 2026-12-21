import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { resolveRuntimePaths } from "../src/runtime/paths.ts";
import { parseFieldTemplate } from "../src/field/store.ts";

const REPO = resolve(import.meta.dirname, "..");

it("v1.5.1 real Pi: field prepare/start -> natural task -> report -> feedback undo -> seal -> normal work", async () => {
  const root = mkdtempSync(join(tmpdir(), "field-ext-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  writeFileSync(join(cwd, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  const xdg = join(root, "xdg");
  mkdirSync(xdg);
  const env: Record<string, string> = {
    ADAPTIVE_PI_MODE: "daily", HOME: root,
    XDG_CONFIG_HOME: join(xdg, "config"), XDG_DATA_HOME: join(xdg, "data"),
    XDG_STATE_HOME: join(xdg, "state"), XDG_CACHE_HOME: join(xdg, "cache"),
    ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "0", ADAPTIVE_PI_WORKSPACE_GUARD: "0",
    ADAPTIVE_PI_COMPUTE_MODE: "full", ADAPTIVE_PI_ALLOWED_RESOURCES: "USTC/deepseek-flash",
    ADAPTIVE_PI_TRACE: join(cwd, "unused-trace.jsonl"), ADAPTIVE_PI_MEMORY_DB: ":memory:",
    ADAPTIVE_PI_FEEDBACK_ENABLED: "1",
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const paths = resolveRuntimePaths({ cwd, env: process.env, runId: "run:field-ext" });
  const template = parseFieldTemplate(readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8"));
  template.scope.project_allowlist = [paths.projectId];
  template.feedback.enabled = true;
  const templatePath = join(root, "template.json");
  writeFileSync(templatePath, JSON.stringify(template));
  let requests = 0;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body); requests += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = { role: "assistant", content: "done" };
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `r-${requests}`, object: "chat.completion.chunk",
      model: payload.model, created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const address = server.address() as { port: number };
  const agentDir = join(cwd, "agent");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider("USTC", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
    models: [{ id: "deepseek-flash", name: "Flash", reasoning: true, thinkingLevelMap: { low: "low" },
      input: ["text"], contextWindow: 32_000, maxTokens: 2_000,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  });
  const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [adaptivePiExtension] });
  await loader.reload();
  const model = modelRuntime.getModel("USTC", "deepseek-flash")!;
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager: settings,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model, thinkingLevel: "low" });
  await session.bindExtensions({ mode: "print", onError: e => { throw e.error; } });
  const command = async (text: string) => {
    await (session as any)._tryExecuteExtensionCommand(text);
  };
  try {
    await command(`/adaptive field prepare ${templatePath}`);
    await command("/adaptive field start");
    await session.prompt("Do a natural task.");
    assert.equal(session.getLastAssistantText(), "done");
    const cycleBase = join(paths.paths.studiesRoot, "cycles");
    const cycles = readFileSync(join(paths.paths.studiesRoot, "control.sqlite")) ? null : null;
    void cycles;
    // Locate the single cycle created by this test.
    const control = await import("node:sqlite");
    const db = new control.DatabaseSync(join(paths.paths.studiesRoot, "control.sqlite"));
    const cycle = db.prepare("SELECT * FROM cycles").get() as any;
    const enrollment = db.prepare("SELECT * FROM enrollments").get() as any;
    assert.equal(cycle.state, "active");
    assert.equal(enrollment.ordinal, 1);
    const closePath = join(cycleBase, cycle.cycle_id, "runs", enrollment.run_id, "close.json");
    assert.equal(existsSync(closePath), true);
    assert.equal(JSON.parse(readFileSync(closePath, "utf8")).closed, true);
    await command("/feedback good");
    const rowsGood = db.prepare("SELECT * FROM feedback WHERE cycle_id = ?").all(cycle.cycle_id) as any[];
    assert.equal(rowsGood.length, 1);
    assert.equal(rowsGood[0].verdict, "good");
    await command("/adaptive report");
    const provisional = JSON.parse(readFileSync(join(cycleBase, cycle.cycle_id, "summary.json"), "utf8"));
    assert.equal(provisional.counts.verified, 1);
    assert.equal(provisional.feedback.effective_records, 1);
    await command("/feedback undo");
    const rowsUndo = db.prepare("SELECT * FROM feedback WHERE cycle_id = ? ORDER BY seq").all(cycle.cycle_id) as any[];
    assert.equal(rowsUndo.length, 2);
    assert.equal(rowsUndo[1].revoked, 1);
    assert.equal(rowsUndo[1].supersedes, rowsUndo[0].feedback_id);
    await command("/adaptive field seal");
    const summary = JSON.parse(readFileSync(join(cycleBase, cycle.cycle_id, "summary.json"), "utf8"));
    assert.equal(summary.counts.verified, 1);
    assert.equal(summary.feedback.effective_records, 0);
    assert.equal(summary.provisional, false);
    assert.equal((db.prepare("SELECT state FROM cycles WHERE cycle_id = ?").get(cycle.cycle_id) as any).state, "sealed");
    db.close();
    // Business continues after seal; no new research events/enrollment occur.
    const beforeRequests = requests;
    await session.prompt("Continue normal development.");
    assert.equal(session.getLastAssistantText(), "done");
    assert.equal(requests, beforeRequests + 1);
    const db2 = new control.DatabaseSync(join(paths.paths.studiesRoot, "control.sqlite"));
    assert.equal((db2.prepare("SELECT COUNT(*) AS n FROM enrollments").get() as any).n, 1);
    db2.close();
  } finally {
    session.dispose();
    server.closeAllConnections(); server.close();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});
