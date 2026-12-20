import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Type, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { formatContextPackBrief, type ContextPack, type FileReference, type FindingWithEvidence, type SymbolReference } from "../context/context-pack.ts";
import { CancelledError, PermissionError, RuntimeError } from "../errors.ts";
import type { Effort } from "./executor.ts";
import { resolveSafeWorkspaceFile } from "./peer-snapshot.ts";
import type { ArtifactStore } from "../context/context-pack.ts";
import { getGitRepoInfo } from "./worktree.ts";
import { inferenceSummary, meteredIO as measureIO, type InferenceBinding } from "../telemetry/inference.ts";
import type { UsageRecord } from "../telemetry/usage.ts";

export type FrameContract = "invariants" | "call_graph" | "interface_constraints" | "custom_schema";

export interface InferenceFrameFileReference extends FileReference {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface InferenceFrameRequest {
  resourceId: string;
  effort?: Effort;
  files: InferenceFrameFileReference[];
  objective: string;
  contract: FrameContract;
  /** Optional TypeBox/JSON schema used when contract === "custom_schema". */
  customSchema?: TSchema | Record<string, unknown>;
  schema?: TSchema | Record<string, unknown>;
  maxCalls?: number;
  maxTokens: number;
  timeoutMs: number;
  taskId?: string;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface InferenceFrameOutput {
  findings: Array<FindingWithEvidence & { evidenceRefs: string[] }>;
  constraints?: string[];
  symbols?: SymbolReference[];
  hypotheses?: string[];
  unknowns?: string[];
  omittedAreas?: string[];
}

const FindingSchema = Type.Object({
  claim: Type.String({ minLength: 1, maxLength: 1000 }),
  evidenceRefs: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 12 }),
  epistemicStatus: Type.Optional(Type.Union([
    Type.Literal("observed"),
    Type.Literal("reported"),
    Type.Literal("hypothesis"),
    Type.Literal("unknown"),
  ])),
});

const SymbolSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  kind: Type.Optional(Type.String()),
});

export const FrameOutputSchema = Type.Object({
  findings: Type.Array(FindingSchema, { maxItems: 40 }),
  constraints: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 40 })),
  symbols: Type.Optional(Type.Array(SymbolSchema, { maxItems: 80 })),
  hypotheses: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 30 })),
  unknowns: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 30 })),
  omittedAreas: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 30 })),
});

export interface LoadedFrameFile {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated: boolean;
}

export interface InferenceFrameMeteredIO extends UsageRecord {
  nonCachedTokens?: number;
  unknown?: boolean;
}

export interface InferenceFrameResult {
  frameId: string;
  resourceId: string;
  contract: FrameContract;
  contractStatus: "valid" | "invalid";
  contractErrors?: string[];
  pack: ContextPack;
  brief: string;
  artifactRef?: string;
  meteredIO: InferenceFrameMeteredIO;
  truncated: boolean;
  omittedAreas: string[];
  callsUsed: number;
  durationMs: number;
  timeoutMs?: number;
}

export interface FrameConsultInput extends InferenceBinding {
  resourceId: string;
  prompt: string;
  systemPrompt?: string;
  effort?: Effort;
  maxTokens?: number;
  timeoutMs?: number;
  taskId?: string;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface FrameConsultOutput {
  summary: string;
  usage: UsageRecord;
}

export interface InferenceFrameRuntime {
  consult(request: FrameConsultInput): Promise<FrameConsultOutput>;
  recordExternalEvent?(event: Record<string, unknown>): unknown;
  artifacts?: ArtifactStore;
  envelope?: unknown;
}

// Calibrated from the non-matrix 043 Flash-low throughput canary (2026-12-19):
// 4k/8k/12k-token slices had 100% structured first-pass at p50 12-13s, p95 20-40s.
// Keep one frame within the ~8k-token slice cap and a 60-90s independent timeout so
// frames stay bounded while avoiding the 042 35s timeout failure mode.
export const MAX_FRAME_FILES = 8;
export const MAX_FRAME_CONCURRENCY = 4;
export const DEFAULT_FRAME_TIMEOUT_MS = 75_000;
export const DEFAULT_FRAME_MAX_TOKENS = 6000;
export const MAX_FRAME_TIMEOUT_MS = 90_000;
export const MAX_FRAME_LINES = 300;
export const MAX_FRAME_FILE_CHARS = 8_000;
export const MAX_FRAME_TOTAL_CHARS = 32_000;

function parseSlice(request: InferenceFrameFileReference, cwd: string): LoadedFrameFile {
  const path = resolveSafeWorkspaceFile(cwd, request.path);
  const raw = readFileSync(path, "utf8");
  const lines = raw.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const startLine = request.startLine ?? 1;
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new RuntimeError("invalid_argument", `Invalid startLine for ${request.path}`);
  }
  const requestedEnd = request.endLine ?? totalLines;
  if (!Number.isInteger(requestedEnd) || requestedEnd < startLine) {
    throw new RuntimeError("invalid_argument", `Invalid endLine for ${request.path}`);
  }
  const endLine = Math.min(requestedEnd, totalLines, startLine + MAX_FRAME_LINES - 1);
  const slice = startLine <= totalLines ? lines.slice(startLine - 1, endLine).join("\n") : "";
  let content = slice;
  let truncated = endLine < Math.min(requestedEnd, totalLines) || startLine > totalLines;
  if (content.length > MAX_FRAME_FILE_CHARS) {
    content = `${content.slice(0, MAX_FRAME_FILE_CHARS)}\n...[truncated]`;
    truncated = true;
  }
  return { path: request.path, startLine, endLine, totalLines, content, truncated };
}

/** Loads explicit public workspace file slices with PeerSnapshot path/symlink boundaries. */
export function loadFrameFiles(
  cwd: string,
  files: readonly InferenceFrameFileReference[],
): { files: LoadedFrameFile[]; truncated: boolean; omittedAreas: string[] } {
  if (!Array.isArray(files) || files.length === 0) {
    throw new RuntimeError("invalid_argument", "files must contain at least one file slice");
  }
  if (files.length > MAX_FRAME_FILES) {
    throw new RuntimeError("invalid_argument", `files exceeds maximum of ${MAX_FRAME_FILES} slices`);
  }
  const loaded: LoadedFrameFile[] = [];
  const omittedAreas: string[] = [];
  let truncated = false;
  let totalChars = 0;
  for (const item of files) {
    if (!item || typeof item.path !== "string" || item.path.trim().length === 0) {
      throw new PermissionError("Invalid workspace-relative file path");
    }
    const file = parseSlice(item, cwd);
    if (totalChars + file.content.length > MAX_FRAME_TOTAL_CHARS) {
      const remaining = Math.max(0, MAX_FRAME_TOTAL_CHARS - totalChars);
      file.content = remaining > 0 ? `${file.content.slice(0, remaining)}\n...[truncated]` : "";
      file.truncated = true;
      truncated = true;
      omittedAreas.push(`${file.path}:${file.startLine}-${file.endLine} (frame budget truncation)`);
    }
    totalChars += file.content.length;
    if (file.truncated) {
      truncated = true;
      omittedAreas.push(`${file.path}:${file.startLine}-${file.endLine} (slice truncated)`);
    }
    loaded.push(file);
  }
  return { files: loaded, truncated, omittedAreas };
}

export const FRAME_SYSTEM_PROMPT = [
  "You are a bounded read-only inference frame. You receive explicit file slices and one local objective.",
  "You have no tools, no network and no workspace write access; reason only from the provided slices.",
  "Return ONLY a JSON object matching the requested contract. Cite evidence as relative path:line.",
].join("\n");

function contractSchema(contract: FrameContract, custom?: TSchema | Record<string, unknown>): TSchema {
  if (contract === "custom_schema" && custom) return custom as TSchema;
  return FrameOutputSchema;
}

function parseModelJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]! : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error("response is not a JSON object");
  }
}

export function validateFrameOutput(
  contract: FrameContract,
  raw: unknown,
  customSchema?: TSchema | Record<string, unknown>,
): { valid: boolean; errors: string[]; output?: InferenceFrameOutput } {
  const errors: string[] = [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = parseModelJson(raw);
    } catch (error) {
      return { valid: false, errors: [`invalid_json: ${String(error)}`] };
    }
  }
  if (contract === "custom_schema" && customSchema) {
    try {
      const schema = contractSchema(contract, customSchema) as TSchema;
      if (!Check(schema, parsed)) return { valid: false, errors: ["custom_schema_mismatch"] };
      // Custom schemas may also include standard ContextPack fields; project them when present.
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)) {
        const output = parsed as InferenceFrameOutput;
        return { valid: true, errors: [], output };
      }
      return {
        valid: true,
        errors: [],
        output: { findings: [], unknowns: [`custom_schema_output:${createHash("sha256").update(JSON.stringify(parsed)).digest("hex").slice(0, 12)}`] },
      };
    } catch (error) {
      return { valid: false, errors: [`custom_schema_error: ${String(error)}`] };
    }
  }
  if (!Check(FrameOutputSchema, parsed)) {
    return { valid: false, errors: ["schema_mismatch"] };
  }
  const output = parsed as InferenceFrameOutput;
  if (contract === "invariants" && output.findings.length === 0) {
    errors.push("invariants_requires_findings");
  }
  if (contract === "call_graph" && (output.symbols?.length ?? 0) === 0 && output.findings.length === 0) {
    errors.push("call_graph_requires_symbols_or_findings");
  }
  if (contract === "interface_constraints" && (output.constraints?.length ?? 0) === 0 && output.findings.length === 0) {
    errors.push("interface_constraints_requires_constraints_or_findings");
  }
  return errors.length === 0 ? { valid: true, errors: [], output } : { valid: false, errors };
}

export function buildFramePrompt(
  loaded: LoadedFrameFile[],
  request: InferenceFrameRequest,
  omittedAreas: string[],
): string {
  const sections = loaded.map((file) =>
    `--- FILE ${file.path}:${file.startLine}-${file.endLine} (of ${file.totalLines})${file.truncated ? " [truncated]" : ""} ---\n${file.content}`,
  );
  const contractHint: Record<FrameContract, string> = {
    invariants: 'Return findings[] with concrete invariant claims and constraints[] where useful. JSON shape: {"findings":[{"claim":"...","evidenceRefs":["path:line"],"epistemicStatus":"observed"}],"constraints":["..."],"unknowns":["..."]}',
    call_graph: 'Return symbols[] (name,path,line,kind) and findings[] describing call relationships. JSON shape: {"findings":[...],"symbols":[{"name":"...","path":"path","line":1,"kind":"function"}],"unknowns":["..."]}',
    interface_constraints: 'Return constraints[] and/or findings[] describing interface preconditions/postconditions. JSON shape: {"findings":[...],"constraints":["..."],"unknowns":["..."]}',
    custom_schema: "Return JSON matching the provided custom schema exactly.",
  };
  const hint = request.contract === "custom_schema"
    ? `${contractHint.custom_schema}\nSchema: ${JSON.stringify(request.customSchema ?? request.schema ?? {})}`
    : contractHint[request.contract];
  return [
    "Local objective:",
    request.objective,
    "",
    "Provided read-only file slices:",
    sections.join("\n\n"),
    ...(omittedAreas.length > 0 ? ["", `Omitted/truncated areas: ${omittedAreas.join("; ")}`] : []),
    "",
    `Contract (${request.contract}):`,
    hint,
    "Evidence must reference provided slice paths and line numbers. Return JSON only.",
  ].join("\n");
}

export class InferenceFrameRunner {
  readonly cwd: string;
  readonly #runtime: InferenceFrameRuntime;
  readonly #now: () => number;

  constructor(options: { cwd: string; runtime: InferenceFrameRuntime; now?: () => number }) {
    this.cwd = options.cwd;
    this.#runtime = options.runtime;
    this.#now = options.now ?? Date.now;
  }

  async run(
    request: InferenceFrameRequest,
    context: { taskId?: string; sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<InferenceFrameResult> {
    if (!request || typeof request.resourceId !== "string" || request.resourceId.trim().length === 0) {
      throw new RuntimeError("invalid_argument", "resourceId must be non-empty");
    }
    if (typeof request.objective !== "string" || request.objective.trim().length === 0) {
      throw new RuntimeError("invalid_argument", "objective must be non-empty");
    }
    if (!["invariants", "call_graph", "interface_constraints", "custom_schema"].includes(request.contract)) {
      throw new RuntimeError("invalid_argument", "Unsupported frame contract");
    }
    if (!Number.isFinite(request.maxTokens) || request.maxTokens <= 0 || !Number.isInteger(request.maxTokens)) {
      throw new RuntimeError("invalid_argument", "maxTokens must be a positive integer");
    }
    if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
      throw new RuntimeError("invalid_argument", "timeoutMs must be positive");
    }
    const effectiveTimeoutMs = Math.min(request.timeoutMs, MAX_FRAME_TIMEOUT_MS);
    const maxCalls = request.maxCalls ?? 1;
    if (!Number.isInteger(maxCalls) || maxCalls < 1) {
      throw new RuntimeError("invalid_argument", "maxCalls must be a positive integer");
    }
    const signal = context.signal ?? request.signal;
    if (signal?.aborted) throw new CancelledError();
    const loaded = loadFrameFiles(this.cwd, request.files);
    const prompt = buildFramePrompt(loaded.files, request, loaded.omittedAreas);
    const inference = inferenceSummary();
    const frameId = inference.spanId;
    const startedAt = this.#now();
    const taskId = context.taskId ?? request.taskId ?? "local";
    const sessionId = context.sessionId ?? request.sessionId;
    let response: FrameConsultOutput;
    try {
      response = await this.#runtime.consult({
        ...inference.binding,
        resourceId: request.resourceId,
        prompt,
        systemPrompt: FRAME_SYSTEM_PROMPT,
        ...(request.effort === undefined ? {} : { effort: request.effort }),
        maxTokens: request.maxTokens,
        timeoutMs: effectiveTimeoutMs,
        taskId,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      const endedAt = this.#now();
      const failure = inference.failure(error);
      this.#runtime.recordExternalEvent?.({
        ...inference.span,
        taskId,
        resourceId: request.resourceId,
        type: "inference_frame",
        startedAt,
        endedAt,
        status: failure.status,
        metadata: {
          ...inference.metadata,
          ...failure.metadata,
          frameId,
          contract: request.contract,
          callsUsed: failure.calls,
          fileCount: loaded.files.length,
          truncated: loaded.truncated,
          ...(sessionId === undefined ? {} : { sessionId }),
        },
      });
      throw error;
    }
    const endedAt = this.#now();
    const meteredIO = measureIO(response.usage ?? {});
    const validation = validateFrameOutput(request.contract, response.summary, request.customSchema ?? request.schema);
    const output: InferenceFrameOutput = validation.output ?? { findings: [] };
    const repositoryRevision = getGitRepoInfo(this.cwd)?.revision ?? "unknown";
    const relevantFiles: FileReference[] = loaded.files.map((file) => ({
      path: file.path,
      startLine: file.startLine,
      endLine: file.endLine,
      ...(file.truncated ? { summary: "slice truncated" } : {}),
    }));
    const omittedAreas = [...new Set([...loaded.omittedAreas, ...(output.omittedAreas ?? [])])];
    const baseUnknowns = [...(output.unknowns ?? [])];
    if (!validation.valid) {
      baseUnknowns.push(`contract_invalid:${validation.errors.join(",")}`);
    }
    const pack: ContextPack = {
      id: randomUUID(),
      repositoryRevision,
      relevantFiles,
      relevantSymbols: output.symbols ?? [],
      findings: output.findings,
      constraints: output.constraints ?? [],
      hypotheses: output.hypotheses ?? [],
      unknowns: baseUnknowns,
      omittedAreas,
      createdAt: endedAt,
    };
    let artifactRef: string | undefined;
    if (this.#runtime.artifacts) {
      const saved = this.#runtime.artifacts.saveContextPack(pack, {
        taskId,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      artifactRef = saved.artifact.id;
    }
    const result: InferenceFrameResult = {
      frameId,
      resourceId: request.resourceId,
      contract: request.contract,
      contractStatus: validation.valid ? "valid" : "invalid",
      ...(validation.valid ? {} : { contractErrors: validation.errors }),
      pack,
      brief: formatContextPackBrief(pack),
      ...(artifactRef === undefined ? {} : { artifactRef }),
      meteredIO,
      truncated: loaded.truncated,
      omittedAreas,
      callsUsed: 1,
      durationMs: Math.max(0, endedAt - startedAt),
      timeoutMs: effectiveTimeoutMs,
    };
    this.#runtime.recordExternalEvent?.({
      ...inference.span,
      taskId,
      resourceId: request.resourceId,
      type: "inference_frame",
      startedAt,
      endedAt,
      status: "completed",
      usage: response.usage,
      metadata: {
        ...inference.metadata,
        frameId,
        contract: request.contract,
        contractStatus: result.contractStatus,
        callsUsed: result.callsUsed,
        fileCount: loaded.files.length,
        truncated: result.truncated,
        meteredIO,
        contextPackId: pack.id,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    });
    return result;
  }
}
