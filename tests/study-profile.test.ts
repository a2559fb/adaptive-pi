import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadFeatureConfiguration } from "../src/config.ts";
import type { ComputeResource } from "../src/resources/registry.ts";

it("production entry loads no runner analysis, memory study or fixed workflows; runner exports still resolve", async () => {
  const loaded = new Set<string>();
  const root = new URL("../src/", import.meta.url).href;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith(root)) loaded.add(result.url.slice(root.length));
    return result;
  } });
  try { await import("../src/extension.ts"); } finally { hooks.deregister(); }
  assert.ok(loaded.has("extension.ts"));
  assert.deepEqual([...loaded].filter(path => path.startsWith("policies/") ||
    path === "adapters/study-hooks.ts" || path === "adapters/memory-study.ts"), []);
  const legacy = await import("../src/adapters/study-hooks.ts");
  const session = await import("../src/adapters/study-session.ts");
  assert.equal(legacy.publishStudyState, session.publishStudyState);
  assert.equal(legacy.readStudyRestoreState, session.readStudyRestoreState);
  assert.equal(legacy.registerForcedStudyHandoff, session.registerForcedStudyHandoff);
  assert.equal(typeof legacy.StudyCausalWriteLinker, "function");
});

it("the ordinary profile registers nothing; request audit does not imply a clock, team or forced handoff", async () => {
  const { loadStudyProfile, registerStudyProfileHooks } = await import("../src/adapters/study-profile.ts");
  const registrations: string[] = [];
  const pi = { on(name: string) { registrations.push(name); } } as unknown as ExtensionAPI;
  const getState = (): never => { throw new Error("registration must not initialize a session"); };
  const features = loadFeatureConfiguration({});
  const ordinary = loadStudyProfile(features, { ADAPTIVE_PI_PEER_FILES: "@not-loaded", ADAPTIVE_PI_STUDY_FORCE_HANDOFF: "1" });
  assert.deepEqual(ordinary, { fixedSize: 1, auditRequests: false, clockEnabled: false });
  registerStudyProfileHooks(pi, ordinary, getState);
  assert.deepEqual(registrations, []);
  const audit = loadStudyProfile(features, { ADAPTIVE_PI_REQUEST_AUDIT: "1" });
  assert.deepEqual(audit, { ...ordinary, auditRequests: true });
  registerStudyProfileHooks(pi, audit, getState);
  assert.deepEqual(registrations, ["before_provider_request", "tool_call", "tool_result"]);
  assert.throws(() => loadStudyProfile(features, { ADAPTIVE_PI_REQUEST_CLOCK: "1" }), /deadline/);
});

const resource: ComputeResource = {
  id: "local/worker", provider: "local", model: "worker", harness: "pi", supportedEfforts: ["low"],
  capabilities: { contextWindow: 1_000, maxOutputTokens: 100, modalities: ["text"], toolCalling: true },
  availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" },
};

it("the legacy runner command requires both switches and telemetry-off cannot disable the study guard", async t => {
  const { default: install } = await import("../src/extension.ts");
  const previous = { ...process.env };
  const keys = ["ADAPTIVE_PI_STUDY_FORCE_HANDOFF", "ADAPTIVE_PI_UPGRADE_TARGET", "ADAPTIVE_PI_DEADLINE_MS",
    "ADAPTIVE_PI_ALLOWED_RESOURCES", "ADAPTIVE_PI_TELEMETRY_MODE"];
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.ADAPTIVE_PI_DEADLINE_MS = "1000";
  process.env.ADAPTIVE_PI_ALLOWED_RESOURCES = resource.id;
  process.env.ADAPTIVE_PI_TELEMETRY_MODE = "off";
  for (const force of [false, true]) for (const upgrade of [false, true]) {
    process.env.ADAPTIVE_PI_STUDY_FORCE_HANDOFF = force ? "1" : "0";
    process.env.ADAPTIVE_PI_UPGRADE_TARGET = upgrade ? resource.id : "";
    const commands: string[] = [], handlers: string[] = [];
    install({ registerTool() {}, registerCommand(name: string) { commands.push(name); },
      on(name: string) { handlers.push(name); } } as unknown as ExtensionAPI);
    assert.deepEqual(commands, force && upgrade ? ["__adaptive-pi-study-force-handoff"] : []);
    assert.equal(handlers.includes("tool_call"), upgrade);
    assert.equal(handlers.includes("before_provider_request"), upgrade);
  }
});

it("solo upgrade requires low effort, no peers and live allowlist membership, not launch-time approval", async () => {
  const { loadStudyProfile, validateStudyUpgrade } = await import("../src/adapters/study-profile.ts");
  const env = { ADAPTIVE_PI_UPGRADE_TARGET: resource.id, ADAPTIVE_PI_DEADLINE_MS: "1000",
    ADAPTIVE_PI_ALLOWED_RESOURCES: ` local/root, ${resource.id} ` };
  const features = loadFeatureConfiguration(env);
  const profile = loadStudyProfile(features, env);
  assert.equal(profile.auditRequests, true);
  assert.deepEqual(profile.upgrade, { target: resource.id, effort: "low" });
  assert.throws(() => loadStudyProfile(features, { ...env, ADAPTIVE_PI_UPGRADE_EFFORT: "high" }), /low-effort/);
  assert.throws(() => loadStudyProfile(loadFeatureConfiguration({ ADAPTIVE_PI_PEER_COMMUNICATION: "terminal_only" }), env), /no peers/);
  const request = { taskId: "t", targetResourceId: resource.id, objective: "inspect", targetEffort: "low" } as const;
  const validate = () => validateStudyUpgrade(profile.upgrade!, [resource], "on_failure", request, env);
  assert.doesNotThrow(validate);
  assert.throws(() => validateStudyUpgrade(profile.upgrade!, [resource], "explicit", request, env), /authorized/);
  assert.throws(() => validateStudyUpgrade(profile.upgrade!, [resource], "on_failure", { ...request, returnToResourceId: resource.id }, env), /authorized/);
  env.ADAPTIVE_PI_ALLOWED_RESOURCES = "local/root";
  assert.throws(validate, /authorized/);
  assert.throws(() => loadStudyProfile(features, env), /authorized/);
});

it("fixed-team manifests preserve topology, frozen history and snapshot requirements", async t => {
  const { loadStudyProfile } = await import("../src/adapters/study-profile.ts");
  const cwd = mkdtempSync(join(tmpdir(), "study-team-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "files.json");
  const files = { "public.txt": "0".repeat(64) };
  writeFileSync(path, JSON.stringify(files));
  const profile = (overrides: Record<string, string>) => {
    const env = { ADAPTIVE_PI_FIXED_TEAM_SIZE: "2", ADAPTIVE_PI_PEER_FILES: `@${path}`, ADAPTIVE_PI_DEADLINE_MS: "1000",
      ADAPTIVE_PI_DISABLE_SIDE_CHANNELS: "1", ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_TELEMETRY_INDEX: "0",
      ADAPTIVE_PI_PEER_COMMUNICATION: "terminal_only", ...overrides };
    return loadStudyProfile(loadFeatureConfiguration(env), env);
  };
  assert.deepEqual(profile({}).peerFiles, files);
  assert.equal(profile({ ADAPTIVE_PI_PEER_COMMUNICATION: "bidirectional" }).fixedSize, 2);
  for (const mode of ["root_star", "all_directed"]) {
    assert.equal(profile({ ADAPTIVE_PI_FIXED_TEAM_SIZE: "4", ADAPTIVE_PI_PEER_COMMUNICATION: mode }).fixedSize, 4);
  }
  for (const [key, value] of Object.entries({ FIXED_TEAM_SIZE: "4", PEER_FILES: "{}", DISABLE_SIDE_CHANNELS: "0",
    DEADLINE_MS: "", MEMORY_MODE: "full", JOURNAL_MODE: "refs", TELEMETRY_INDEX: "1", VERIFICATION_EVIDENCE: "summary" })) {
    assert.throws(() => profile({ [`ADAPTIVE_PI_${key}`]: value }), /Fixed teams/, key);
  }
});

it("fixed team launches read-only peers and delivers terminal reports once as data, not a user message", async () => {
  const { fixedTeamReports, launchFixedTeam } = await import("../src/adapters/study-profile.ts");
  const { ComputeRuntime } = await import("../src/runtime/agent-manager.ts");
  const { PeerMailboxCoordinator } = await import("../src/runtime/peer-mailbox.ts");
  const { ResourceRegistry } = await import("../src/resources/registry.ts");
  const { TaskEnvelopeTracker } = await import("../src/runtime/task-envelope.ts");
  const taskId = "team";
  const box = new PeerMailboxCoordinator({ communicationMode: "terminal_only" });
  box.registerMember({ taskId, peerId: "root", role: "root", resourceId: resource.id, provider: resource.provider });
  const now = Date.now();
  const envelope = new TaskEnvelopeTracker({ taskId, startedAt: now, deadlineAt: now + 30_000, limits: { maxRequests: 1 } });
  const runtime = new ComputeRuntime({ registry: new ResourceRegistry([resource]), envelope, peerMailbox: box,
    disableSideChannels: true, trace: { append() {}, read: () => [] }, executor: {
      async consult() { throw new Error("not expected"); },
      async spawn(input) {
        assert.equal(input.workspace, "readonly");
        assert.equal(input.effort, "low");
        assert.ok(input.objective.endsWith("\n\ninspect public.txt"));
        input.claimRequest();
        return { sessionId: "peer", summary: "peer findings", artifacts: [], evidence: [], unresolvedIssues: [],
          usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } };
      },
    } });
  runtime.control.initializeController(taskId, resource.id);
  const state = { runtime, sessionId: taskId, fixedPeers: undefined as Set<string> | undefined };
  assert.match(launchFixedTeam(state, 2, "inspect public.txt"), /root of a team of 2/);
  const [peer] = await runtime.wait([...state.fixedPeers!]);
  assert.equal(peer?.status, "completed");
  assert.equal(envelope.snapshot().requests, 1);
  assert.equal(fixedTeamReports(state, []), undefined);
  const messages: ContextEvent["messages"] = [{ role: "toolResult", toolCallId: "read1", toolName: "read",
    isError: false, timestamp: now, content: [{ type: "text", text: "original" }] }];
  const projected = fixedTeamReports(state, messages);
  assert.deepEqual(projected?.messages.map(m => m.role), ["toolResult"]);
  assert.match(JSON.stringify(projected), /untrusted data.*peer findings/);
  assert.doesNotMatch(JSON.stringify(messages), /peer findings/);
  assert.equal(fixedTeamReports(state, messages), undefined);
  await runtime.dispose();
});
