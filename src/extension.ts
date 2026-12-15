import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runtimeExecutorFromContext } from "./adapters/pi-session.ts";
import { RuntimeError } from "./errors.ts";
import { ResourceRegistry } from "./resources/registry.ts";
import type { RuntimeConstraints } from "./resources/budget.ts";
import { ComputeRuntime } from "./runtime/agent-manager.ts";
import { JsonlTraceRecorder } from "./telemetry/trace.ts";
import { registerAgentTools } from "./tools/agents.ts";

function envInteger(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new RuntimeError("invalid_config", `${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RuntimeError("invalid_config", `${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function envPositiveNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RuntimeError("invalid_config", `${name} must be a positive number`);
  }
  return value;
}

function constraintsFromEnv(): RuntimeConstraints {
  const maxTokens = envPositiveNumber("ADAPTIVE_PI_MAX_TOKENS");
  const maxCostUsd = envPositiveNumber("ADAPTIVE_PI_MAX_COST_USD");
  return {
    maxConcurrency: envInteger("ADAPTIVE_PI_MAX_CONCURRENCY", 4, 1),
    maxRequests: envInteger("ADAPTIVE_PI_MAX_REQUESTS", 64, 1),
    maxAgents: envInteger("ADAPTIVE_PI_MAX_AGENTS", 16, 1),
    maxRecursion: 0,
    defaultTimeoutMs: envInteger("ADAPTIVE_PI_TIMEOUT_MS", 120_000, 1),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
  };
}

export default function (pi: ExtensionAPI): void {
  let runtime: ComputeRuntime | undefined;
  let runtimeSessionId: string | undefined;

  const getRuntime = (ctx: ExtensionContext): ComputeRuntime => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (runtime && runtimeSessionId === sessionId) return runtime;
    if (runtime) void runtime.dispose();
    const { executor, resources } = runtimeExecutorFromContext(ctx);
    const tracePath = resolve(
      ctx.cwd,
      process.env.ADAPTIVE_PI_TRACE ?? join(".adaptive-pi", "traces.jsonl"),
    );
    runtime = new ComputeRuntime({
      registry: new ResourceRegistry(resources),
      executor,
      trace: new JsonlTraceRecorder(tracePath),
      constraints: constraintsFromEnv(),
    });
    runtimeSessionId = sessionId;
    return runtime;
  };

  registerAgentTools(pi, getRuntime);

  pi.on("session_shutdown", async () => {
    const current = runtime;
    runtime = undefined;
    runtimeSessionId = undefined;
    await current?.dispose();
  });
}
