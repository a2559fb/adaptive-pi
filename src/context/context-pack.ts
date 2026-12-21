import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface FileReference {
  path: string;
  startLine?: number;
  endLine?: number;
  summary?: string;
}

export interface SymbolReference {
  name: string;
  path: string;
  line?: number;
  kind?: string;
}

export interface EvidenceRef {
  id: string;
  kind: "file" | "diff" | "command" | "trace" | "evaluation" | "artifact";
  ref: string;
  revision?: string;
  summary?: string;
}

export interface FindingWithEvidence {
  claim: string;
  evidenceRefs: string[];
  epistemicStatus?: "observed" | "reported" | "hypothesis" | "unknown";
}

/**
 * Standardized cross-model evidence index (DESIGN §12.2).
 * Structured for verification rather than opaque prose summaries.
 */
export interface ContextPack {
  id: string;
  repositoryRevision: string;
  relevantFiles: FileReference[];
  relevantSymbols: SymbolReference[];
  findings: FindingWithEvidence[];
  constraints: string[];
  reproduction?: EvidenceRef[];
  hypotheses: string[];
  unknowns: string[];
  omittedAreas: string[];
  /** Optional provider allowlist restricting cross-provider transmission (v0.7, Roadmap §10.2). */
  allowedProviders?: string[];
  createdAt: number;
}

export type ContextPackInput = Omit<ContextPack, "id" | "createdAt"> & {
  id?: string;
  createdAt?: number;
};

export interface ArtifactRef {
  id: string;
  kind: "patch" | "context_pack" | "file" | "log" | "report" | "checkpoint";
  path: string;
  hash?: string;
  revision?: string;
  byteLength?: number;
  taskId?: string;
  sessionId?: string;
  allowedProviders?: string[];
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export function isProviderAllowed(allowedProviders: readonly string[] | undefined, provider: string | undefined): boolean {
  if (!allowedProviders || allowedProviders.length === 0) return true;
  if (!provider) return false;
  return allowedProviders.includes(provider);
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function formatContextPackBrief(pack: ContextPack, maxChars = 4000): string {
  const lines: string[] = [
    `[ContextPack ${pack.id} @ ${pack.repositoryRevision}]`,
    "Note: This context pack is structured evidence from another step; verify critical facts directly.",
  ];
  if (pack.constraints.length > 0) {
    lines.push(`Constraints: ${pack.constraints.join("; ")}`);
  }
  if (pack.relevantFiles.length > 0) {
    lines.push(
      "Relevant files:\n" +
        pack.relevantFiles
          .map((f) => {
            const loc = f.startLine !== undefined ? `:${f.startLine}${f.endLine ? `-${f.endLine}` : ""}` : "";
            return `- ${f.path}${loc}${f.summary ? ` (${f.summary})` : ""}`;
          })
          .join("\n"),
    );
  }
  if (pack.relevantSymbols.length > 0) {
    lines.push(
      "Relevant symbols:\n" +
        pack.relevantSymbols
          .map((s) => `- ${s.name} @ ${s.path}${s.line !== undefined ? `:${s.line}` : ""}`)
          .join("\n"),
    );
  }
  if (pack.findings.length > 0) {
    lines.push(
      "Findings:\n" +
        pack.findings
          .map(
            (f) =>
              `- [${f.epistemicStatus ?? "reported"}] ${f.claim}` +
              (f.evidenceRefs.length > 0 ? ` (refs: ${f.evidenceRefs.join(", ")})` : ""),
          )
          .join("\n"),
    );
  }
  if (pack.reproduction && pack.reproduction.length > 0) {
    lines.push(
      "Reproduction:\n" +
        pack.reproduction.map((r) => `- ${r.kind}:${r.ref}${r.summary ? ` — ${r.summary}` : ""}`).join("\n"),
    );
  }
  if (pack.hypotheses.length > 0) lines.push(`Hypotheses: ${pack.hypotheses.join("; ")}`);
  if (pack.unknowns.length > 0) lines.push(`Unknowns: ${pack.unknowns.join("; ")}`);
  if (pack.omittedAreas.length > 0) lines.push(`Omitted areas: ${pack.omittedAreas.join("; ")}`);

  const rendered = lines.join("\n");
  return rendered.length <= maxChars ? rendered : `${rendered.slice(0, maxChars)}\n...[truncated]`;
}

/**
 * Local artifact & ContextPack registry storing metadata/hashes by reference.
 * Avoids copying large logs/files into trace or memory records (DESIGN §12, §15.6).
 */
export class ArtifactStore {
  readonly baseDir: string;
  readonly #artifacts = new Map<string, ArtifactRef>();
  readonly #contextPacks = new Map<string, ContextPack>();
  readonly #onRegister?: (artifact: ArtifactRef) => void;
  readonly #disabled: boolean;

  constructor(baseDir: string, options?: { onRegister?: (artifact: ArtifactRef) => void; disabled?: boolean }) {
    this.baseDir = resolve(baseDir);
    if (options?.onRegister) this.#onRegister = options.onRegister;
    this.#disabled = options?.disabled === true;
  }

  writeTextArtifact(options: {
    id?: string;
    kind: ArtifactRef["kind"];
    filename: string;
    content: string;
    revision?: string;
    taskId?: string;
    sessionId?: string;
    allowedProviders?: string[];
    metadata?: Record<string, unknown>;
  }): ArtifactRef {
    const id = options.id ?? randomUUID();
    const safeName = options.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const filePath = join(this.baseDir, safeName);
    if (!this.#disabled) {
      mkdirSync(this.baseDir, { recursive: true });
      writeFileSync(filePath, options.content, "utf8");
    }
    const ref: ArtifactRef = {
      id,
      kind: options.kind,
      path: filePath,
      hash: sha256(options.content),
      byteLength: Buffer.byteLength(options.content, "utf8"),
      createdAt: Date.now(),
      ...(options.revision === undefined ? {} : { revision: options.revision }),
      ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.allowedProviders === undefined ? {} : { allowedProviders: [...options.allowedProviders] }),
      ...(options.metadata === undefined ? {} : { metadata: structuredClone(options.metadata) }),
    };
    this.#artifacts.set(ref.id, ref);
    this.#onRegister?.(structuredClone(ref));
    return structuredClone(ref);
  }

  registerFileRef(options: {
    id?: string;
    kind?: ArtifactRef["kind"];
    path: string;
    revision?: string;
    taskId?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }): ArtifactRef {
    const absPath = resolve(options.path);
    let byteLength: number | undefined;
    let hash: string | undefined;
    if (existsSync(absPath)) {
      const stat = statSync(absPath);
      if (stat.isFile()) {
        byteLength = stat.size;
        if (stat.size <= 1_048_576) {
          hash = sha256(readFileSync(absPath));
        }
      }
    }
    const ref: ArtifactRef = {
      id: options.id ?? randomUUID(),
      kind: options.kind ?? "file",
      path: absPath,
      createdAt: Date.now(),
      ...(hash === undefined ? {} : { hash }),
      ...(byteLength === undefined ? {} : { byteLength }),
      ...(options.revision === undefined ? {} : { revision: options.revision }),
      ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.metadata === undefined ? {} : { metadata: structuredClone(options.metadata) }),
    };
    this.#artifacts.set(ref.id, ref);
    this.#onRegister?.(structuredClone(ref));
    return structuredClone(ref);
  }

  saveContextPack(input: ContextPackInput, meta?: { taskId?: string; sessionId?: string }): { pack: ContextPack; artifact: ArtifactRef } {
    const pack: ContextPack = {
      id: input.id ?? randomUUID(),
      repositoryRevision: input.repositoryRevision,
      relevantFiles: structuredClone(input.relevantFiles),
      relevantSymbols: structuredClone(input.relevantSymbols),
      findings: structuredClone(input.findings),
      constraints: [...input.constraints],
      ...(input.reproduction === undefined ? {} : { reproduction: structuredClone(input.reproduction) }),
      hypotheses: [...input.hypotheses],
      unknowns: [...input.unknowns],
      omittedAreas: [...input.omittedAreas],
      ...(input.allowedProviders === undefined ? {} : { allowedProviders: [...input.allowedProviders] }),
      createdAt: input.createdAt ?? Date.now(),
    };
    this.#contextPacks.set(pack.id, pack);
    const artifact = this.writeTextArtifact({
      id: `ctxpack:${pack.id}`,
      kind: "context_pack",
      filename: `context-pack-${pack.id}.json`,
      content: JSON.stringify(pack, null, 2),
      revision: pack.repositoryRevision,
      ...(meta?.taskId === undefined ? {} : { taskId: meta.taskId }),
      ...(meta?.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
      ...(pack.allowedProviders === undefined ? {} : { allowedProviders: pack.allowedProviders }),
    });
    return { pack: structuredClone(pack), artifact };
  }

  getContextPack(id: string): ContextPack | undefined {
    const existing = this.#contextPacks.get(id);
    if (existing) return structuredClone(existing);
    if (this.#disabled) return undefined;
    const filePath = join(this.baseDir, `context-pack-${id.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
    if (!existsSync(filePath)) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ContextPack;
    this.#contextPacks.set(parsed.id, parsed);
    return structuredClone(parsed);
  }

  getArtifact(id: string): ArtifactRef | undefined {
    const ref = this.#artifacts.get(id);
    return ref ? structuredClone(ref) : undefined;
  }

  listArtifacts(): ArtifactRef[] {
    return [...this.#artifacts.values()].map((ref) => structuredClone(ref));
  }
}
