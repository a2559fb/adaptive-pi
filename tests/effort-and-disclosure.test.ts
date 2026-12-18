import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Model } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { MemoryDisclosure } from "../src/memory/disclosure.ts";
import { MemoryRecall } from "../src/memory/recall.ts";
import { MemoryRetrieval } from "../src/memory/retrieval.ts";
import { MemoryStore } from "../src/memory/store.ts";
import {
  extractProviderPayloadEffort,
  extractProviderReceiptEffort,
  resolveEffortAudit,
} from "../src/resources/effort.ts";

const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  delete process.env.ADAPTIVE_PI_MEMORY_DB;
  delete process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE;
  delete process.env.ADAPTIVE_PI_ALLOWED_RESOURCES;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const flashNoMediumModel = {
  id: "deepseek-flash",
  name: "DeepSeek Flash",
  provider: "USTC",
  api: "openai-responses",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  thinkingLevelMap: {
    off: "off",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
  contextWindow: 64_000,
  maxTokens: 4_000,
  cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
} as unknown as Model<any>;

const astraModel = {
  id: "gpt-6.3-astra",
  name: "Astra",
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  contextWindow: 128_000,
  maxTokens: 8_000,
  cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 0 },
} as unknown as Model<any>;

describe("Round 024 effort resolution audit & Round 027 V2 entity_counts disclosure", () => {
  it("flags silent medium->high clamping and distinguishes outbound payload vs unknown provider receipt (024-effort-resolution-check)", () => {
    const clampedMed = resolveEffortAudit({
      model: flashNoMediumModel,
      requestedEffort: "medium",
      providerPayloadEffort: "high",
    });
    assert.deepEqual(clampedMed.supportedEfforts, ["off", "low", "high", "max"]);
    assert.equal(clampedMed.requestedEffort, "medium");
    assert.equal(clampedMed.piResolvedEffort, "high");
    assert.equal(clampedMed.effortClamped, true, "silent medium->high clamp MUST be flagged");
    assert.equal(clampedMed.providerPayloadEffort, "high");
    assert.equal(clampedMed.providerObservedEffort, "unknown");

    const nativeLow = resolveEffortAudit({
      model: flashNoMediumModel,
      requestedEffort: "low",
      providerPayloadEffort: "low",
    });
    assert.equal(nativeLow.piResolvedEffort, "low");
    assert.equal(nativeLow.effortClamped, false);

    const nativeHigh = resolveEffortAudit({
      model: flashNoMediumModel,
      requestedEffort: "high",
      providerPayloadEffort: "high",
    });
    assert.equal(nativeHigh.piResolvedEffort, "high");
    assert.equal(nativeHigh.effortClamped, false);

    // Outbound wire payload extraction across API dialects
    assert.equal(extractProviderPayloadEffort({ reasoning: { effort: "low" } }), "low");
    assert.equal(extractProviderPayloadEffort({ reasoning_effort: "high" }), "high");
    assert.equal(extractProviderPayloadEffort({ output_config: { effort: "medium" } }), "medium");
    assert.equal(extractProviderPayloadEffort({ thinking: { type: "disabled" } }), "off");
    assert.equal(extractProviderPayloadEffort({ thinking: { type: "enabled", budget_tokens: 2048 } }), "budget:2048");
    assert.equal(
      extractProviderPayloadEffort({ generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } } }),
      "low",
    );
    assert.equal(extractProviderPayloadEffort({ model: "x" }), undefined);

    // Receipt remains "unknown" when provider does not attest observed effort
    assert.equal(extractProviderReceiptEffort({ role: "assistant" }), "unknown");
    assert.equal(extractProviderReceiptEffort({ providerObservedEffort: "low" }), "low");
  });

  it("records requestedEffort, piResolvedEffort, providerPayloadEffort, and providerObservedEffort in extension trace", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-r024-ext-"));
    tempDirs.push(cwd);
    const tracePath = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";

    const ext = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const beforeReq = ext.handlers.get("before_provider_request")![0]!;
    const msgEnd = ext.handlers.get("message_end")![0]!;
    const ctx = {
      cwd,
      mode: "print",
      signal: undefined,
      model: flashNoMediumModel,
      thinkingLevel: "high",
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashNoMediumModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "s-r024" },
    } as unknown as ExtensionToolContext;

    const returnedPayload = await beforeReq(
      { type: "before_provider_request", payload: { model: "deepseek-flash", reasoning: { effort: "high" } } },
      ctx,
    );
    assert.equal(returnedPayload, undefined, "before_provider_request audit must be read-only");

    await msgEnd(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "USTC",
          model: "deepseek-flash",
          stopReason: "stop",
          thinkingLevel: "high",
          content: [{ type: "text", text: "done" }],
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60 },
          timestamp: Date.now(),
        },
      },
      ctx,
    );

    const events = readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; metadata?: Record<string, unknown> });
    const inf = events.find((e) => e.type === "root_inference");
    assert.ok(inf);
    assert.equal(inf.metadata?.piResolvedEffort, "high");
    assert.equal(inf.metadata?.providerPayloadEffort, "high");
    assert.equal(inf.metadata?.providerObservedEffort, "unknown");
  });

  it("enforces filter-first isolation, real tool query hints, and context re-filtering for V2 entity_counts (027-permission-and-delivery-audit)", async () => {
    const store = new MemoryStore(":memory:");
    const retrieval = new MemoryRetrieval(store);
    const recall = new MemoryRecall(retrieval);
    const disclosure = new MemoryDisclosure(store, recall);

    const runtimeWrite = (projectId: string, sessionId: string, resourceIdVal: string, content: string, allowedProviders?: string[], validUntil?: number) => {
      return store.write(
        {
          kind: "observation",
          content,
          epistemicStatus: "observed",
          scope: {
            projectId,
            sessionId,
            resourceId: resourceIdVal,
            ...(allowedProviders ? { allowedProviders } : {}),
          },
          ...(validUntil === undefined ? {} : { validUntil }),
        },
        { actorType: "runtime", actorId: "rt", projectId, sessionId, allowObservations: true },
      );
    };

    // Authorized project convention + resource observations in project-A
    const recProj = store.write(
      { kind: "semantic", content: "Gateway must strip X-Debug headers", scope: { projectId: "proj-A", sessionId: "prev-1" } },
      { actorType: "model", actorId: "openai-codex/gpt-6.3-astra", projectId: "proj-A", sessionId: "prev-1", allowObservations: true },
    );
    runtimeWrite("proj-A", "prev-1", "USTC/deepseek-flash", "event=root_inference | status=failed | failureCategory=provider_error");
    runtimeWrite("proj-A", "prev-2", "USTC/deepseek-flash", "event=root_inference | status=completed | durationMs=4200");
    // Provider-restricted observation (ONLY openai-codex may see!)
    runtimeWrite("proj-A", "prev-2", "openai-codex/gpt-6.3-astra", "event=root_inference | status=completed", ["openai-codex"]);
    // Unauthorized: other project, expired record, and current session
    runtimeWrite("proj-B", "prev-9", "USTC/deepseek-flash", "other project secret observation");
    runtimeWrite("proj-A", "prev-3", "USTC/deepseek-flash", "expired obs", undefined, 100);
    runtimeWrite("proj-A", "curr-s", "USTC/deepseek-flash", "current session self-obs");

    const now = 5_000;
    const codexAccess = {
      actorType: "model" as const,
      actorId: "openai-codex/gpt-6.3-astra",
      provider: "openai-codex",
      projectId: "proj-A",
      sessionId: "curr-s",
      allowObservations: true,
    };

    const v2Codex = disclosure.disclose("entity_counts", "Update gateway handler", codexAccess, {
      now,
      maxChars: 600,
      authorizedResourceIds: ["openai-codex/gpt-6.3-astra", "USTC/deepseek-flash"],
    });
    assert.equal(v2Codex.mode, "entity_counts");
    assert.equal(v2Codex.recordCount, 1);
    assert.equal(v2Codex.observationCount, 3); // 2 flash + 1 astra (proj-B, expired, curr-s excluded!)
    assert.match(v2Codex.formatted, /project records: 1/);
    assert.match(v2Codex.formatted, /resource USTC\/deepseek-flash: 2 observations/);
    assert.match(v2Codex.formatted, /resource openai-codex\/gpt-6\.3-astra: 1 observations/);
    assert.match(v2Codex.formatted, /memory_search\(kinds=\["observation"\], resourceId="USTC\/deepseek-flash"\)/);
    assert.equal(v2Codex.formatted.includes("proj-B"), false);
    assert.equal(v2Codex.formatted.includes("://"), false, "must NOT emit fabricated URI schemes");

    // Switching active provider to USTC MUST exclude openai-codex-restricted observation!
    const ustcAccess = { ...codexAccess, actorId: "USTC/deepseek-flash", provider: "USTC" };
    const v2Ustc = disclosure.disclose("entity_counts", "", ustcAccess, {
      now,
      maxChars: 600,
      authorizedResourceIds: ["openai-codex/gpt-6.3-astra", "USTC/deepseek-flash"],
    });
    assert.equal(v2Ustc.observationCount, 2);
    assert.equal(v2Ustc.formatted.includes("gpt-6.3-astra"), false);

    // Deleting project record immediately drops project record count to 0!
    store.deleteRecord(recProj.id, { actorType: "user", projectId: "proj-A", allowObservations: true });
    const v2AfterDel = disclosure.disclose("entity_counts", "", ustcAccess, {
      now,
      maxChars: 600,
      authorizedResourceIds: ["USTC/deepseek-flash"],
    });
    assert.equal(v2AfterDel.recordCount, 0);
    assert.equal(v2AfterDel.formatted.includes("project records"), false);

    // Extension context hook re-filters entity_counts on provider switch (e.g. after handoff)
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-r027-ctx-"));
    tempDirs.push(cwd);
    const dbPath = join(cwd, "mem.sqlite");
    const diskStore = new MemoryStore(dbPath);
    diskStore.write(
      {
        kind: "observation",
        content: "event=root_inference | status=completed",
        epistemicStatus: "observed",
        scope: { projectId: "p-ctx", sessionId: "old-s", resourceId: "openai-codex/gpt-6.3-astra", allowedProviders: ["openai-codex"] },
      },
      { actorType: "runtime", actorId: "rt", projectId: "p-ctx", sessionId: "old-s", allowObservations: true },
    );
    diskStore.close();

    process.env.ADAPTIVE_PI_TRACE = join(cwd, "t.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = dbPath;
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "entity_counts";
    process.env.ADAPTIVE_PI_PROJECT_ID = "p-ctx";
    const ext = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const beforeStart = ext.handlers.get("before_agent_start")![0]!;
    const ctxFilter = ext.handlers.get("context")![0]!;

    const makeCtx = (m: Model<any>) =>
      ({
        cwd,
        mode: "print",
        signal: undefined,
        model: m,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [astraModel, flashNoMediumModel] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => "live-s" },
      }) as unknown as ExtensionToolContext;

    const started = (await beforeStart(
      { type: "before_agent_start", messageType: "user", prompt: "Fix gateway", systemPrompt: "BASE" },
      makeCtx(astraModel),
    )) as { message?: { customType: string; content: string; display: boolean; details: Record<string, unknown> } };
    assert.ok(started?.message);
    assert.match(started.message.content, /gpt-6\.3-astra/);

    // Now provider switches to USTC -> context handler MUST strip the openai-codex-only entity_counts message!
    const filtered = (await ctxFilter(
      { type: "context", messages: [{ role: "custom", ...started.message }] },
      makeCtx(flashNoMediumModel),
    )) as { messages?: Array<{ content?: string }> } | undefined;
    assert.ok(filtered?.messages);
    assert.equal(filtered.messages.length, 0, "provider-restricted entity_counts message must be stripped on handoff to USTC");
    delete process.env.ADAPTIVE_PI_PROJECT_ID;
  });
});
