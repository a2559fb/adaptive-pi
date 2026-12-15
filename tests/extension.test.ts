import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Model } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { PiExecutor, modelsToResources } from "../src/adapters/pi-session.ts";
import { PermissionError } from "../src/errors.ts";

const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model = {
  id: "flash",
  name: "Flash",
  provider: "demo",
  api: "openai-completions",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  contextWindow: 32_000,
  maxTokens: 2_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<any>;

describe("Pi extension", () => {
  it("loads with Pi's extension loader and registers all Phase 1 tools", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const names = [...(loaded.extensions[0]?.tools.keys() ?? [])].sort();
    assert.deepEqual(names, [
      "cancel_agent",
      "consult_model",
      "get_resources",
      "inspect_agent",
      "list_models",
      "spawn_agent",
      "wait_agents",
    ]);
  });

  it("advertises the child workspace limits before a caller attempts a spawn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const description = loaded.extensions[0]!.tools.get("spawn_agent")!.definition.description;
    assert.match(description, /readonly.*shared.*edit.*write/);
    assert.match(description, /No bash, isolated workspace or allowNetwork:true/);
  });

  it("wires list_models, get_resources and consult_model through the runtime", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const tracePath = join(cwd, "custom-trace.jsonl");
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0]!;

    let receivedPrompt = "";
    let receivedReasoning: string | undefined;
    const fakeRegistry = {
      getAvailable: () => [model],
      streamSimple: (_model: unknown, context: { messages: Array<{ content: unknown }> }, options: { reasoning?: string }) => {
        receivedPrompt = String(context.messages[0]?.content ?? "");
        receivedReasoning = options.reasoning;
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "consult answer" }],
            api: "openai-completions",
            provider: "demo",
            model: "flash",
            usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { total: 0.002 } },
            stopReason: "stop",
            timestamp: Date.now(),
            durationMs: 4,
          }),
        };
      },
    } as unknown as ModelRegistry;
    const ctx = {
      cwd,
      signal: undefined,
      modelRegistry: fakeRegistry,
      sessionManager: { getSessionId: () => "session-1" },
    } as unknown as ExtensionToolContext;
    const textOf = (toolResult: { content: Array<{ type: string; text?: string }> }) =>
      toolResult.content.map((block) => block.text ?? "").join("");

    const list = extension.tools.get("list_models")!.definition;
    for (const params of [{}, { verbose: false }]) {
      const compact = await list.execute("t1", params, undefined, undefined, ctx);
      assert.deepEqual(JSON.parse(textOf(compact)), [{ id: "demo/flash" }]);
    }
    const verbose = await list.execute("t1-full", { verbose: true }, undefined, undefined, ctx);
    assert.deepEqual(JSON.parse(textOf(verbose)), [{
      id: "demo/flash",
      provider: "demo",
      model: "flash",
      capabilities: modelsToResources([model])[0]!.capabilities,
    }]);

    const resources = await extension.tools.get("get_resources")!.definition.execute("t2", {}, undefined, undefined, ctx);
    const resourcePayload = JSON.parse(textOf(resources)) as {
      resources: Array<{ id: string }>;
      budget: { maxConcurrency: number };
    };
    assert.equal(resourcePayload.resources[0]?.id, "demo/flash");
    assert.equal(resourcePayload.budget.maxConcurrency, 4);

    const secret = "SECRET_TOOL_PROMPT";
    const consulted = await extension.tools.get("consult_model")!.definition.execute(
      "t3",
      { resourceId: "demo/flash", prompt: secret, effort: "high" },
      undefined,
      undefined,
      ctx,
    );
    const payload = JSON.parse(textOf(consulted)) as { summary: string; usage: { totalTokens: number } };
    assert.equal(payload.summary, "consult answer");
    assert.equal(payload.usage.totalTokens, 5);
    assert.equal(receivedPrompt, secret);
    assert.equal(receivedReasoning, "high");
    const trace = readFileSync(tracePath, "utf8");
    assert.match(trace, /"status":"completed"/);
    assert.equal(trace.includes(secret), false);
    const finished = trace
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { status: string; metadata?: { sessionId?: string } })
      .find((event) => event.status === "completed");
    assert.equal(finished?.metadata?.sessionId, "session-1");
  });

  it("keeps workspace and network permission checks in the Pi adapter", async () => {
    const executor = new PiExecutor({
      modelRegistry: {} as ModelRegistry,
      models: [model],
      cwd: tmpdir(),
    });
    const signal = new AbortController().signal;
    const base = {
      resource: modelsToResources([model])[0]!,
      objective: "test",
      workspace: "readonly" as const,
      signal,
      claimRequest: () => {},
    };
    await assert.rejects(executor.spawn({ ...base, workspace: "isolated" }), PermissionError);
    await assert.rejects(executor.spawn({ ...base, tools: ["bash"] }), PermissionError);
    await assert.rejects(executor.spawn({ ...base, allowNetwork: true }), PermissionError);
    await assert.rejects(
      executor.spawn({ ...base, workspace: "shared", allowNetwork: false, tools: ["bash"] }),
      PermissionError,
    );
    await assert.rejects(
      executor.spawn({ ...base, workspace: "shared", tools: ["bash"] }),
      PermissionError,
    );
  });
});
