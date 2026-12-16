import type { JournalMode } from "../config.ts";
import type { JournalEntry, SessionJournalStore } from "../memory/journal.ts";

export interface JournalSessionContext {
  projectId: string;
  sessionId: string;
  repositoryRevision?: string;
  workspaceId?: string;
  allowedProviders?: string[];
  retentionUntil?: number;
}

/**
 * Passive Pi lifecycle -> SessionJournal capture adapter (Roadmap §7.3–7.5).
 * Strictly enforces runtime sourceActor attribution and excludes hidden reasoning blocks,
 * credentials (via redactSensitiveText inside SessionJournalStore), and raw shell dumps.
 */
export class SessionJournalCapture {
  readonly #store: SessionJournalStore;
  readonly #mode: JournalMode;
  #seq = 0;

  constructor(store: SessionJournalStore, mode: JournalMode) {
    this.#store = store;
    this.#mode = mode;
  }

  get mode(): JournalMode {
    return this.#mode;
  }

  captureUserPrompt(ctx: JournalSessionContext, prompt: string, messageRef?: string): JournalEntry | undefined {
    if (this.#mode === "off") return undefined;
    const trimmed = prompt.trim();
    if (trimmed.length === 0) return undefined;
    this.#seq += 1;
    return this.#store.append(
      {
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        messageRef: messageRef ?? `msg:${ctx.sessionId}:user:${this.#seq}`,
        sourceActor: "user",
        rawText: trimmed,
        contentRef: `session:${ctx.sessionId}:user:${this.#seq}`,
        ...(ctx.repositoryRevision === undefined ? {} : { repositoryRevision: ctx.repositoryRevision }),
        ...(ctx.workspaceId === undefined ? {} : { workspaceId: ctx.workspaceId }),
        ...(ctx.allowedProviders === undefined ? {} : { allowedProviders: ctx.allowedProviders }),
        ...(ctx.retentionUntil === undefined ? {} : { retentionUntil: ctx.retentionUntil }),
      },
      this.#mode,
    );
  }

  captureAssistantMessage(
    ctx: JournalSessionContext,
    contentBlocks: ReadonlyArray<{ type?: string; text?: string }>,
    messageRef?: string,
  ): JournalEntry | undefined {
    if (this.#mode === "off") return undefined;
    // Strictly capture visible text only; NEVER store hidden reasoning / thinking blocks (§7.5).
    const visibleText = contentBlocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (visibleText.length === 0) return undefined;
    this.#seq += 1;
    return this.#store.append(
      {
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        messageRef: messageRef ?? `msg:${ctx.sessionId}:assistant:${this.#seq}`,
        sourceActor: "assistant",
        rawText: visibleText,
        contentRef: `session:${ctx.sessionId}:assistant:${this.#seq}`,
        ...(ctx.repositoryRevision === undefined ? {} : { repositoryRevision: ctx.repositoryRevision }),
        ...(ctx.workspaceId === undefined ? {} : { workspaceId: ctx.workspaceId }),
        ...(ctx.allowedProviders === undefined ? {} : { allowedProviders: ctx.allowedProviders }),
        ...(ctx.retentionUntil === undefined ? {} : { retentionUntil: ctx.retentionUntil }),
      },
      this.#mode,
    );
  }

  captureToolSummary(
    ctx: JournalSessionContext,
    toolCallId: string,
    toolName: string,
    summary: string,
    artifactRefs: string[] = [],
  ): JournalEntry | undefined {
    if (this.#mode === "off") return undefined;
    const trimmed = summary.trim();
    if (trimmed.length === 0 && artifactRefs.length === 0) return undefined;
    return this.#store.append(
      {
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        messageRef: `tool:${toolCallId}`,
        sourceActor: "tool",
        rawText: `${toolName}: ${trimmed}`.trim(),
        contentRef: `tool_call:${toolCallId}`,
        artifactRefs,
        ...(ctx.repositoryRevision === undefined ? {} : { repositoryRevision: ctx.repositoryRevision }),
        ...(ctx.workspaceId === undefined ? {} : { workspaceId: ctx.workspaceId }),
        ...(ctx.allowedProviders === undefined ? {} : { allowedProviders: ctx.allowedProviders }),
        ...(ctx.retentionUntil === undefined ? {} : { retentionUntil: ctx.retentionUntil }),
      },
      this.#mode,
    );
  }
}
