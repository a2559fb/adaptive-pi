import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { MemoryDisclosure } from "../src/memory/disclosure.ts";
import { DeterministicIndexer } from "../src/memory/indexing.ts";
import { MemoryRecall } from "../src/memory/recall.ts";
import { MemoryRetrieval } from "../src/memory/retrieval.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { computeWorkspaceIdentity, VerificationLedger } from "../src/telemetry/verification.ts";

const EXTENSION_PATH = resolve("src/extension.ts");

function makeAssistantMessage(
  model: Model<any>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

describe("v1.0 independent review regressions", () => {
  it("preserves search history across unrelated observation writes while invalidating cache (Review §2.1)", () => {
    const store = new MemoryStore(":memory:");
    try {
      const indexer = new DeterministicIndexer({ store, projectId: "P" });
      const retrieval = new MemoryRetrieval(store);
      const access = {
        projectId: "P",
        sessionId: "S",
        actorType: "model" as const,
        actorId: "openai-codex/gpt-6.3-astra",
        provider: "openai-codex",
      };

      const observed: Array<[string, number | undefined, boolean]> = [];
      for (let i = 0; i < 3; i += 1) {
        indexer.indexTraceEvent({
          traceId: "trace",
          spanId: `s${i}`,
          taskId: "S",
          resourceId: "openai-codex/gpt-6.3-astra",
          type: "root_inference",
          startedAt: i + 1,
          endedAt: i + 2,
          status: "completed",
          metadata: { sessionId: "S" },
        });
        const d = retrieval.search({ query: "absentcontract", kinds: ["semantic"] }, access).diagnostics;
        observed.push([d.indexRevision, d.consecutiveNoMatchCount, Boolean(d.repeatedQuery)]);
      }

      // Index revision advances each time (cache invalidated), yet repeat/no-match history is preserved!
      assert.deepEqual(observed, [
        ["rev-1", 1, false],
        ["rev-2", 2, true],
        ["rev-3", 3, true],
      ]);

      // Different provider/session boundary starts with an isolated fresh history
      const otherAccess = { ...access, provider: "USTC", actorId: "USTC/deepseek-flash" };
      const otherDiag = retrieval.search({ query: "absentcontract", kinds: ["semantic"] }, otherAccess).diagnostics;
      assert.equal(otherDiag.consecutiveNoMatchCount, 1);
      assert.equal(otherDiag.repeatedQuery, undefined);

      // Adding a matching semantic record is immediately visible despite prior misses and resets consecutiveNoMatch
      const created = store.write(
        {
          kind: "semantic",
          content: "absentcontract production rule v2",
          epistemicStatus: "reported",
          scope: { projectId: "P", sessionId: "S" },
        },
        access,
      );
      const hitRes = retrieval.search({ query: "absentcontract", kinds: ["semantic"] }, access);
      assert.equal(hitRes.hits.length, 1);
      assert.equal(hitRes.hits[0]!.id, created.id);
      assert.equal(hitRes.diagnostics.newResultCount, 1);
      assert.equal(hitRes.diagnostics.consecutiveNoMatchCount, undefined);

      // Repeating same query with unchanged hit reports newResultCount=0, repeatedQuery=true
      const hitRes2 = retrieval.search({ query: "absentcontract", kinds: ["semantic"] }, access);
      assert.equal(hitRes2.diagnostics.newResultCount, 0);
      assert.equal(hitRes2.diagnostics.repeatedQuery, true);

      // Deleting the record bumps deletionRevision and cleans session search state
      store.deleteRecord(created.id, { projectId: "P", sessionId: "S", actorType: "user" });
      const afterDel = retrieval.search({ query: "absentcontract", kinds: ["semantic"] }, access);
      assert.equal(afterDel.hits.length, 0);
      assert.equal(afterDel.diagnostics.consecutiveNoMatchCount, 1);
      assert.equal(afterDel.diagnostics.repeatedQuery, undefined);
    } finally {
      store.db.close();
    }
  });

  it("enforces K2 verification boundaries for mid-command edits, missing pre-snapshot, and 2001-file truncation (Review §2.2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-review-ver-"));
    try {
      const put = (name: string, value: string) => writeFileSync(join(dir, name), value);
      const assess = (
        pre: ReturnType<typeof computeWorkspaceIdentity> | null,
        post: ReturnType<typeof computeWorkspaceIdentity>,
        current: ReturnType<typeof computeWorkspaceIdentity>,
      ) => {
        const ledger = new VerificationLedger();
        ledger.record({
          source: "project_public_test",
          criterionRef: "ci",
          commandSummary: "python3 ci_gate.py",
          checkerVersion: "1",
          workingDirLabel: "demo",
          gitRevision: post.gitRevision,
          preWorktreeDigest: pre ? pre.worktreeDigest : "unknown",
          postWorktreeDigest: post.worktreeDigest,
          preCheckerDigest: pre ? pre.testDigest : "unknown",
          postCheckerDigest: post.testDigest,
          executed: true,
          exitCode: 0,
          outcome: "pass",
          coverageScope: "unknown",
          evidenceRefs: [],
          observedAt: Date.now(),
          digestComplete: Boolean(pre?.digestComplete && post.digestComplete),
          truncated: Boolean(pre?.truncated || post.truncated),
        });
        return {
          assessed: ledger.assess(current)[0]!,
          summary: ledger.formatFactualSummary(current),
        };
      };

      // Case 1: Normal check then edit -> stale_artifact
      put("a.ts", "const x = 1;");
      const a = computeWorkspaceIdentity(dir);
      put("a.ts", "const x = 2;");
      const b = computeWorkspaceIdentity(dir);
      assert.equal(a.digestComplete, true);
      assert.equal(assess(a, a, b).assessed.validity, "stale_artifact");

      // Case 2: Source mutated DURING check (pre != post, current == post) -> needs_reverification
      const during = assess(a, b, b);
      assert.equal(during.assessed.validity, "needs_reverification");
      assert.equal(during.assessed.reason, "artifact_mutated_during_check");
      assert.match(during.summary, /artifact_mutated_during_check/);

      // Case 3: Missing pre-snapshot -> needs_reverification
      const missingPre = assess(null, b, b);
      assert.equal(missingPre.assessed.validity, "needs_reverification");

      // Case 4: 2,001 files exceeds default 2,000 cap -> truncated=true, digestComplete=false, NOT current!
      for (let i = 1; i < 2000; i += 1) {
        put(`a${i}.ts`, "export {};");
      }
      put("zz.ts", "const y = 1;");
      const c = computeWorkspaceIdentity(dir);
      put("zz.ts", "const y = 2;");
      const d = computeWorkspaceIdentity(dir);
      assert.equal(c.fileCount, 2000);
      assert.equal(c.truncated, true);
      assert.equal(c.omittedFiles, 1);
      assert.equal(c.digestComplete, false);
      const truncAssess = assess(c, c, d);
      assert.equal(truncAssess.assessed.validity, "needs_reverification");
      assert.equal(truncAssess.assessed.reason, "worktree_scan_truncated");
      assert.match(truncAssess.summary, /Digest coverage incomplete/);
      assert.match(truncAssess.summary, /truncated at 2000 files \(1 omitted\)/);

      // Case 5: Large-file metadata fallback marks digestComplete=false -> needs_reverification
      const smallDir = mkdtempSync(join(tmpdir(), "adaptive-review-big-"));
      try {
        writeFileSync(join(smallDir, "big.bin"), "0123456789abcdef");
        const bigId = computeWorkspaceIdentity(smallDir, { maxSingleFileBytes: 8 });
        assert.equal(bigId.metadataFallbackFiles, 1);
        assert.equal(bigId.digestComplete, false);
        assert.equal(assess(bigId, bigId, bigId).assessed.validity, "needs_reverification");
      } finally {
        rmSync(smallDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits schema-valid V2 entity_counts tool hints matching real memory_search & memory_aggregate schemas (Review §3.2)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-review-v2-"));
    const prevEnv = {
      ADAPTIVE_PI_MEMORY_MODE: process.env.ADAPTIVE_PI_MEMORY_MODE,
      ADAPTIVE_PI_COMPUTE_MODE: process.env.ADAPTIVE_PI_COMPUTE_MODE,
    };
    const store = new MemoryStore(":memory:");
    try {
      process.env.ADAPTIVE_PI_MEMORY_MODE = "full";
      process.env.ADAPTIVE_PI_COMPUTE_MODE = "off";
      const loaded = await discoverAndLoadExtensions([EXTENSION_PATH], cwd);
      const ext = loaded.extensions[0]!;
      const searchSchema = ext.tools.get("memory_search")!.definition.parameters as {
        properties: Record<string, { items?: { enum?: string[] } }>;
      };
      const aggSchema = ext.tools.get("memory_aggregate")!.definition.parameters as {
        properties: Record<string, { enum?: string[] }>;
      };

      const validSearchProps = new Set(Object.keys(searchSchema.properties));
      const validKinds = new Set(searchSchema.properties.kinds?.items?.enum ?? []);
      const validDatasets = new Set(aggSchema.properties.dataset?.enum ?? []);

      const access = { projectId: "P", sessionId: "S-current", actorType: "model" as const, provider: "openai-codex" };
      store.write(
        {
          kind: "semantic",
          content: "contract v2",
          epistemicStatus: "reported",
          scope: { projectId: "P", sessionId: "S-prev" },
        },
        access,
      );
      store.write(
        {
          kind: "observation",
          content: "root_inference failed",
          epistemicStatus: "observed",
          scope: { projectId: "P", sessionId: "S-prev", resourceId: "USTC/deepseek-flash" },
        },
        { projectId: "P", sessionId: "S-prev", actorType: "runtime" },
      );

      const disc = new MemoryDisclosure(store, new MemoryRecall(new MemoryRetrieval(store)));
      const out = disc.disclose("entity_counts", "", access, {
        authorizedResourceIds: ["USTC/deepseek-flash"],
      });

      assert.doesNotMatch(out.formatted, /\bkind=/, "must not use singular kind=");
      assert.doesNotMatch(out.formatted, /"decision"/, "must not reference nonexistent kind 'decision'");
      assert.ok(validSearchProps.has("kinds"));
      assert.ok(validSearchProps.has("resourceId"));
      assert.match(out.formatted, /kinds=\["semantic","procedural","episodic"\]/);
      assert.match(out.formatted, /kinds=\["observation"\], resourceId="USTC\/deepseek-flash"/);
      assert.match(out.formatted, /memory_aggregate\(dataset="events", resourceId="USTC\/deepseek-flash"\)/);

      // Verify every mentioned enum value exists in real tool schemas
      for (const k of ["semantic", "procedural", "episodic", "observation"]) {
        assert.ok(validKinds.has(k), `kind ${k} must exist in memory_search schema`);
      }
      assert.ok(validDatasets.has("events"));
    } finally {
      store.db.close();
      if (prevEnv.ADAPTIVE_PI_MEMORY_MODE === undefined) delete process.env.ADAPTIVE_PI_MEMORY_MODE;
      else process.env.ADAPTIVE_PI_MEMORY_MODE = prevEnv.ADAPTIVE_PI_MEMORY_MODE;
      if (prevEnv.ADAPTIVE_PI_COMPUTE_MODE === undefined) delete process.env.ADAPTIVE_PI_COMPUTE_MODE;
      else process.env.ADAPTIVE_PI_COMPUTE_MODE = prevEnv.ADAPTIVE_PI_COMPUTE_MODE;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("injects explicit non-user host controller-transition message ONLY on handoff controlVersion switch (Review §2.3)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-review-handoff-"));
    const agentDir = join(cwd, ".pi-agent");
    const prevEnv: Record<string, string | undefined> = {
      ADAPTIVE_PI_ALLOWED_RESOURCES: process.env.ADAPTIVE_PI_ALLOWED_RESOURCES,
      ADAPTIVE_PI_MEMORY_MODE: process.env.ADAPTIVE_PI_MEMORY_MODE,
      ADAPTIVE_PI_MEMORY_DISCLOSURE: process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE,
    };

    try {
      process.env.ADAPTIVE_PI_ALLOWED_RESOURCES = "openai-codex/gpt-6.3-astra,USTC/deepseek-flash";
      process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
      process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "off";

      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
        modelsPath: null,
        allowModelNetwork: false,
      });
      const seenByAstra: Context[] = [];
      const seenByFlash: Context[] = [];

      modelRuntime.registerProvider("openai-codex", {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:1",
        apiKey: "test-key",
        models: [
          {
            id: "gpt-6.3-astra",
            name: "GPT 6.3 Astra",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 16000,
          },
        ],
        streamSimple: (model: Model<Api>, context: Context) => {
          seenByAstra.push(structuredClone(context));
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const msg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc-handoff-1",
                  name: "handoff",
                  arguments: {
                    targetResourceId: "USTC/deepseek-flash",
                    targetEffort: "low",
                    returnPolicy: "explicit",
                    objective: "Fix module X and verify.",
                  },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "done", reason: "toolUse", message: msg });
            stream.end();
          });
          return stream;
        },
      });

      let flashTurn = 0;
      modelRuntime.registerProvider("USTC", {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:2",
        apiKey: "test-key",
        models: [
          {
            id: "deepseek-flash",
            name: "DeepSeek Flash",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 16000,
          },
        ],
        streamSimple: (model: Model<Api>, context: Context) => {
          flashTurn += 1;
          seenByFlash.push(structuredClone(context));
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const msg = makeAssistantMessage(
              model,
              [{ type: "text", text: "Executed directly as USTC/deepseek-flash." }],
              "stop",
            );
            stream.push({ type: "done", reason: "stop", message: msg });
            stream.end();
          });
          return stream;
        },
      });

      const astraModel = modelRuntime.getModel("openai-codex", "gpt-6.3-astra");
      assert.ok(astraModel, "astra model registered");

      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: [EXTENSION_PATH],
      });
      await resourceLoader.reload();

      const { session } = await createAgentSession({
        cwd,
        agentDir,
        model: astraModel,
        thinkingLevel: "medium",
        modelRuntime,
        resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
      });

      await session.prompt("Please fix module X.");

      // Turn 1 on Astra: NO transition message
      assert.equal(seenByAstra.length, 1);
      const astraTexts = JSON.stringify(seenByAstra[0]!.messages);
      assert.doesNotMatch(astraTexts, /Controller Transition/);

      // Turn 1 on Flash: MUST receive explicit host controller-transition message
      assert.equal(seenByFlash.length, 1);
      assert.equal(flashTurn, 1);
      const flashMsgs = seenByFlash[0]!.messages;
      const transitionMatches = flashMsgs.filter((m) =>
        JSON.stringify(m).includes("Runtime Host Status — Controller Transition"),
      );
      assert.equal(transitionMatches.length, 1, "exactly one controller transition message delivered to target");
      const transitionText = JSON.stringify(transitionMatches[0]);
      assert.match(transitionText, /previousController: openai-codex\/gpt-6\.3-astra/);
      assert.match(transitionText, /activeController: USTC\/deepseek-flash \(controlVersion=2, effort=low\)/);
      assert.match(transitionText, /pendingObjective: Fix module X and verify\./);
      assert.match(transitionText, /not a user message/);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
