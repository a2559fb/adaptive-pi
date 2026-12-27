import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../../../src/memory/provenance.ts";
import {
  createAuditCounter,
  recordExcluded,
  redactHistoryText,
  type CoverageStatus,
  type SourceEvent,
  type SourceLoadResult,
  type SourceManifest,
} from "./manifest.ts";

function sanitizeText(raw: string): { text: string; redactions: number } {
  const base = redactSensitiveText(raw);
  const extra = redactHistoryText(base);
  const changed = base !== raw ? 1 : 0;
  return { text: extra.text, redactions: extra.redactions + changed };
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function matchesAnyGlob(path: string, globs: string[] | undefined): boolean {
  if (!globs || globs.length === 0) return false;
  return globs.some((g) => globToRegex(g).test(path));
}

function toIso(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "1970-01-01T00:00:00.000Z";
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return NaN;
  return Date.parse(iso);
}

/**
 * Load source O: read-only raw observations strictly at or before `as_of_utc`.
 * Excludes non-observation kinds, inactive/superseded/retracted rows, and expired rows.
 */
export function loadObservations(manifest: SourceManifest): SourceLoadResult {
  const audit = createAuditCounter("O");
  const events: SourceEvent[] = [];
  const asOfMs = parseIsoMs(manifest.as_of_utc);
  if (!manifest.sqlite_path || !existsSync(manifest.sqlite_path)) {
    audit.notes.push("sqlite_path unavailable");
    return { events, audit, coverage: "unavailable" };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(manifest.sqlite_path, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, kind, content, status, created_at, valid_until, session_id, allowed_providers
         FROM memory_records
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{
        id: string;
        kind: string;
        content: string;
        status: string;
        created_at: number;
        valid_until: number | null;
        session_id: string | null;
        allowed_providers: string | null;
      }>;

    audit.discovered = rows.length;
    audit.authorized = rows.length;
    const revokedEvents = new Set(manifest.revoked_event_ids ?? []);

    let seq = 0;
    for (const row of rows) {
      audit.parsed++;
      if (row.kind !== "observation") {
        recordExcluded(audit, `non_observation:${row.kind}`);
        continue;
      }
      if (row.status !== "active") {
        audit.revoked_or_expired++;
        continue;
      }
      if (revokedEvents.has(row.id) || revokedEvents.has(`obs:${row.id}`)) {
        audit.revoked_or_expired++;
        continue;
      }
      if (Number.isFinite(asOfMs) && row.created_at > asOfMs) {
        recordExcluded(audit, "after_as_of");
        continue;
      }
      if (row.valid_until !== null && Number.isFinite(asOfMs) && row.valid_until <= asOfMs) {
        audit.revoked_or_expired++;
        continue;
      }
      const { text, redactions } = sanitizeText(row.content);
      if (!text.trim()) {
        recordExcluded(audit, "empty_after_redaction");
        continue;
      }
      let allowedProviders: string[] | undefined = manifest.default_allowed_providers;
      if (row.allowed_providers) {
        try {
          const parsed = JSON.parse(row.allowed_providers) as unknown;
          if (Array.isArray(parsed)) {
            allowedProviders = parsed.filter((x): x is string => typeof x === "string");
          }
        } catch {
          // Keep default if column malformed.
        }
      }
      seq++;
      events.push({
        snapshot_id: manifest.snapshot_id,
        project_alias: manifest.project_alias,
        branch_id: "observations",
        ...(row.session_id ? { session_alias: row.session_id } : {}),
        event_id: `obs:${row.id}`,
        parent_event_id: null,
        sequence: seq,
        occurred_at: toIso(row.created_at),
        occurred_at_ms: row.created_at,
        source: "observation",
        source_group: "O",
        actor: "runtime",
        field: "observation",
        source_revision: "obs-v1",
        policy_revision: manifest.policy_revision,
        ...(allowedProviders ? { allowed_providers: allowedProviders } : {}),
        ...(row.valid_until !== null ? { retention_until_ms: row.valid_until } : {}),
        locator: `obs:${row.id}`,
        state: "available",
        raw_text: text,
        redaction_count: redactions,
      });
      audit.included++;
    }
    return { events, audit, coverage: "complete" };
  } catch (err) {
    audit.failed++;
    audit.notes.push(`sqlite read error: ${err instanceof Error ? err.message : String(err)}`);
    return { events, audit, coverage: "unavailable" };
  } finally {
    db?.close();
  }
}

function splitDiffByFileAndHunk(diffText: string): Array<{ file: string; hunkIndex: number; text: string }> {
  const chunks: Array<{ file: string; hunkIndex: number; text: string }> = [];
  const fileSections = diffText.split(/(?=^diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const section of fileSections) {
    const headerMatch = section.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const file = headerMatch ? headerMatch[2] : "unknown";
    const hunkParts = section.split(/(?=^@@ )/m);
    const meta = hunkParts[0]?.trim() ?? "";
    const hunks = hunkParts.slice(1);
    if (hunks.length === 0) {
      if (meta) chunks.push({ file, hunkIndex: 0, text: meta });
      continue;
    }
    hunks.forEach((h, i) => {
      chunks.push({ file, hunkIndex: i + 1, text: `file: ${file}\n${h.trim()}` });
    });
  }
  return chunks;
}

function splitMarkdownByHeading(content: string): Array<{ heading: string; text: string }> {
  const parts = content.split(/(?=^#{1,4}\s+)/m);
  const out: Array<{ heading: string; text: string }> = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const firstLine = trimmed.split("\n", 1)[0] ?? "";
    const heading = firstLine.startsWith("#") ? firstLine.replace(/^#+\s*/, "").trim() : "(intro)";
    out.push({ heading, text: trimmed });
  }
  return out;
}

/**
 * Load source G: strictly reachable commits from `manifest.git_head` (plus optional tracked docs).
 * Splits commit diffs by file + hunk to prevent truncation loss.
 */
export function loadGitEngineering(manifest: SourceManifest): SourceLoadResult {
  const audit = createAuditCounter("G");
  const events: SourceEvent[] = [];
  const asOfMs = parseIsoMs(manifest.as_of_utc);
  if (!manifest.git_dir || !manifest.git_head || !existsSync(manifest.git_dir)) {
    audit.notes.push("git_dir or git_head unavailable");
    return { events, audit, coverage: "unavailable" };
  }

  const git = (args: string[]): string =>
    execFileSync("git", ["-C", manifest.git_dir!, ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });

  let headFull: string;
  try {
    headFull = git(["rev-parse", "--verify", `${manifest.git_head}^{commit}`]).trim();
  } catch {
    audit.failed++;
    audit.notes.push("git_head could not be resolved");
    return { events, audit, coverage: "unavailable" };
  }

  const excludedCommits = new Set(manifest.excluded_commits ?? []);
  const revokedEvents = new Set(manifest.revoked_event_ids ?? []);
  const revLines = git(["rev-list", "--reverse", "--format=%H%x09%cI%x09%s", headFull])
    .split("\n")
    .filter((l) => l && !l.startsWith("commit "));

  let seq = 0;
  let coverage: CoverageStatus = "complete";
  for (const line of revLines) {
    const [sha, commitIso, subject] = line.split("\t");
    if (!sha || !commitIso) continue;
    const shortSha = sha.slice(0, 7);
    const commitMs = parseIsoMs(commitIso);
    audit.discovered++;
    audit.authorized++;
    if (excludedCommits.has(sha) || excludedCommits.has(shortSha)) {
      recordExcluded(audit, "excluded_commit");
      continue;
    }
    if (Number.isFinite(asOfMs) && Number.isFinite(commitMs) && commitMs > asOfMs) {
      recordExcluded(audit, "after_as_of");
      continue;
    }
    audit.parsed++;

    // Commit message event
    let fullMsg = subject ?? "";
    try {
      fullMsg = git(["show", "--no-patch", "--format=%B", sha]).trim();
    } catch {
      audit.failed++;
      coverage = "partial";
      continue;
    }
    const msgEventId = `git:${shortSha}:msg`;
    if (revokedEvents.has(msgEventId)) {
      audit.revoked_or_expired++;
    } else {
      const sanMsg = sanitizeText(`commit ${shortSha} (${commitIso})\n${fullMsg}`);
      seq++;
      events.push({
        snapshot_id: manifest.snapshot_id,
        project_alias: manifest.project_alias,
        branch_id: `git:${headFull.slice(0, 7)}`,
        event_id: msgEventId,
        parent_event_id: null,
        sequence: seq,
        occurred_at: commitIso,
        occurred_at_ms: Number.isFinite(commitMs) ? commitMs : 0,
        source: "git",
        source_group: "G",
        actor: "engineering",
        field: "commit_message",
        source_revision: shortSha,
        policy_revision: manifest.policy_revision,
        ...(manifest.default_allowed_providers ? { allowed_providers: manifest.default_allowed_providers } : {}),
        locator: msgEventId,
        state: "available",
        raw_text: sanMsg.text,
        redaction_count: sanMsg.redactions,
      });
      audit.included++;
    }

    // Commit diff split by file + hunk
    let diff = "";
    try {
      diff = git(["show", "--no-color", "--format=", "--unified=3", sha]);
    } catch {
      audit.notes.push(`diff read failed for ${shortSha}`);
      coverage = "partial";
      continue;
    }
    const hunks = splitDiffByFileAndHunk(diff);
    for (const hunk of hunks) {
      audit.discovered++;
      audit.authorized++;
      if (matchesAnyGlob(hunk.file, manifest.excluded_globs)) {
        recordExcluded(audit, "excluded_glob");
        continue;
      }
      if (hunk.file.endsWith("Cargo.lock") || hunk.file.endsWith("package-lock.json") || hunk.file.endsWith(".lock")) {
        recordExcluded(audit, "lockfile_noise");
        continue;
      }
      audit.parsed++;
      const evId = `git:${shortSha}:${hunk.file}#h${hunk.hunkIndex}`;
      if (revokedEvents.has(evId)) {
        audit.revoked_or_expired++;
        continue;
      }
      const san = sanitizeText(`commit ${shortSha} ${subject ?? ""}\n${hunk.text}`);
      seq++;
      events.push({
        snapshot_id: manifest.snapshot_id,
        project_alias: manifest.project_alias,
        branch_id: `git:${headFull.slice(0, 7)}`,
        event_id: evId,
        parent_event_id: msgEventId,
        sequence: seq,
        occurred_at: commitIso,
        occurred_at_ms: Number.isFinite(commitMs) ? commitMs : 0,
        source: "git",
        source_group: "G",
        actor: "engineering",
        field: "diff_hunk",
        source_revision: shortSha,
        policy_revision: manifest.policy_revision,
        ...(manifest.default_allowed_providers ? { allowed_providers: manifest.default_allowed_providers } : {}),
        locator: evId,
        state: "available",
        raw_text: san.text,
        redaction_count: san.redactions,
      });
      audit.included++;
    }
  }

  // Tracked documentation files at git_head
  if (manifest.include_docs !== false) {
    let headIso = manifest.as_of_utc;
    try {
      headIso = git(["show", "--no-patch", "--format=%cI", headFull]).trim();
    } catch {
      // Keep as_of_utc fallback.
    }
    const headMs = parseIsoMs(headIso);
    const files = git(["ls-tree", "-r", "--name-only", headFull])
      .split("\n")
      .filter((f) => /\.md$/i.test(f));

    for (const file of files) {
      if (matchesAnyGlob(file, manifest.excluded_globs)) {
        audit.discovered++;
        recordExcluded(audit, "excluded_glob");
        continue;
      }
      let content = "";
      try {
        content = git(["show", `${headFull}:${file}`]);
      } catch {
        audit.discovered++;
        audit.authorized++;
        audit.failed++;
        coverage = "partial";
        continue;
      }
      const sections = splitMarkdownByHeading(content);
      sections.forEach((sec, idx) => {
        audit.discovered++;
        audit.authorized++;
        audit.parsed++;
        const evId = `doc:${headFull.slice(0, 7)}:${file}#s${idx + 1}`;
        if (revokedEvents.has(evId)) {
          audit.revoked_or_expired++;
          return;
        }
        const san = sanitizeText(`doc ${file} (${sec.heading})\n${sec.text}`);
        seq++;
        events.push({
          snapshot_id: manifest.snapshot_id,
          project_alias: manifest.project_alias,
          branch_id: `git:${headFull.slice(0, 7)}`,
          event_id: evId,
          parent_event_id: null,
          sequence: seq,
          occurred_at: headIso,
          occurred_at_ms: Number.isFinite(headMs) ? headMs : 0,
          source: "doc",
          source_group: "G",
          actor: "engineering",
          field: "doc_section",
          source_revision: headFull.slice(0, 7),
          policy_revision: manifest.policy_revision,
          ...(manifest.default_allowed_providers ? { allowed_providers: manifest.default_allowed_providers } : {}),
          locator: evId,
          state: "available",
          raw_text: san.text,
          redaction_count: san.redactions,
        });
        audit.included++;
      });
    }
  }

  return { events, audit, coverage };
}

interface RawPiEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  firstKeptEntryId?: string;
  summary?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolName?: string;
    isError?: boolean;
  };
}

function isEchoOrInjectedUserText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^<memory[_-]?context>|^<recalled[_-]?memory>|^\[adaptive-pi recall\]/i.test(t)) return true;
  return false;
}

function extractVisibleBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null && (block as { type?: string }).type === "text") {
      const txt = (block as { text?: unknown }).text;
      if (typeof txt === "string" && txt.trim()) parts.push(txt);
    }
  }
  return parts.join("\n");
}

function summarizeToolResult(msg: NonNullable<RawPiEntry["message"]>): string | undefined {
  const toolName = msg.toolName ?? "unknown";
  // Exclude memory_search / memory_read echoes so recalled snippets cannot masquerade as primary history (H08).
  if (toolName === "memory_search" || toolName === "memory_read" || toolName === "memory_aggregate") {
    return undefined;
  }
  const raw = extractVisibleBlocks(msg.content).trim();
  if (!raw) return undefined;
  const firstLine = raw.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  const clipped = Array.from(firstLine).slice(0, 180).join("");
  const status = msg.isError ? "error" : "ok";
  return `[tool:${toolName} status=${status}] ${clipped}`;
}

/**
 * Load source J: strictly authorized host session histories.
 * Walks `parentId` backward from `allowed_leaf_id` (NEVER guesses branch ancestry by line order).
 * Excludes hidden thinking, toolCall raw args, system prompts, custom web-search blobs, and memory echoes.
 */
export function loadSessionHistory(manifest: SourceManifest): SourceLoadResult {
  const audit = createAuditCounter("J");
  const events: SourceEvent[] = [];
  const asOfMs = parseIsoMs(manifest.as_of_utc);
  const revokedSessions = new Set(manifest.revoked_sessions ?? []);
  const revokedEvents = new Set(manifest.revoked_event_ids ?? []);
  const includeToolSummaries = manifest.include_tool_summaries ?? true;

  if (manifest.allowed_sessions.length === 0) {
    return { events, audit, coverage: "unavailable" };
  }

  let coverage: CoverageStatus = "complete";
  let sessionsLoaded = 0;

  for (const spec of manifest.allowed_sessions) {
    if (spec.revoked || revokedSessions.has(spec.session_alias)) {
      audit.revoked_or_expired++;
      audit.notes.push(`session ${spec.session_alias} revoked`);
      continue;
    }
    if (!existsSync(spec.file_path)) {
      audit.incomplete++;
      coverage = "partial";
      audit.notes.push(`session file missing: ${spec.session_alias}`);
      continue;
    }

    let rawLines: string[];
    try {
      rawLines = readFileSync(spec.file_path, "utf8").split("\n").filter((l) => l.trim());
    } catch {
      audit.failed++;
      coverage = "partial";
      audit.notes.push(`session read error: ${spec.session_alias}`);
      continue;
    }

    const byId = new Map<string, RawPiEntry>();
    let totalRawEntries = 0;
    for (const line of rawLines) {
      let obj: RawPiEntry;
      try {
        obj = JSON.parse(line) as RawPiEntry;
      } catch {
        audit.failed++;
        coverage = "partial";
        continue;
      }
      if (obj.type === "session") continue;
      totalRawEntries++;
      audit.discovered++;
      if (typeof obj.id === "string" && obj.id.length > 0) {
        byId.set(obj.id, obj);
      } else {
        audit.incomplete++;
        coverage = "partial";
      }
    }

    // Strict parentId traversal from allowed_leaf_id to null (rejects sibling / abandoned branches & cycles).
    if (!spec.allowed_leaf_id || !byId.has(spec.allowed_leaf_id)) {
      audit.incomplete += totalRawEntries;
      coverage = "partial";
      audit.notes.push(`branch leaf unresolved for ${spec.session_alias}: ${spec.allowed_leaf_id}`);
      continue;
    }

    const chain: RawPiEntry[] = [];
    const visited = new Set<string>();
    let curId: string | null | undefined = spec.allowed_leaf_id;
    let chainBroken = false;
    while (curId !== null && curId !== undefined) {
      if (visited.has(curId)) {
        chainBroken = true;
        break;
      }
      visited.add(curId);
      const entry = byId.get(curId);
      if (!entry) {
        chainBroken = true;
        break;
      }
      chain.push(entry);
      curId = entry.parentId ?? null;
    }

    if (chainBroken) {
      audit.incomplete += chain.length;
      coverage = "partial";
      audit.notes.push(`broken parentId chain in ${spec.session_alias}`);
      continue;
    }

    chain.reverse();
    const unreachableCount = totalRawEntries - chain.length;
    if (unreachableCount > 0) {
      recordExcluded(audit, "unreachable_or_abandoned_branch", unreachableCount);
    }

    sessionsLoaded++;
    // Detect compaction pruning: if a compaction event references firstKeptEntryId that isn't present or precedes gap.
    for (const entry of chain) {
      if (entry.type === "compaction") {
        if (entry.firstKeptEntryId && !byId.has(entry.firstKeptEntryId)) {
          coverage = "partial";
          audit.notes.push(`compaction pruned pre-checkpoint source in ${spec.session_alias}`);
        }
      }
    }

    let seq = 0;
    for (const entry of chain) {
      const eid = entry.id!;
      const scopedEventId = `${spec.session_alias}:${eid}`;
      const evMs = parseIsoMs(entry.timestamp);
      const evIso = entry.timestamp ?? toIso(0);

      // Policy/retention/revocation checks
      if (revokedEvents.has(eid) || revokedEvents.has(scopedEventId)) {
        audit.revoked_or_expired++;
        continue;
      }
      if (spec.retention_until_ms !== undefined && Number.isFinite(asOfMs) && spec.retention_until_ms <= asOfMs) {
        audit.revoked_or_expired++;
        continue;
      }
      if (Number.isFinite(asOfMs) && Number.isFinite(evMs) && evMs > asOfMs) {
        recordExcluded(audit, "after_as_of");
        continue;
      }
      audit.authorized++;

      if (entry.type !== "message" || !entry.message) {
        if (entry.type === "compaction") {
          // Summary-only compaction checkpoints are NOT treated as primary user/assistant evidence (§1.2, H07).
          recordExcluded(audit, "compaction_summary_excluded");
        } else {
          recordExcluded(audit, `non_message:${entry.type ?? "unknown"}`);
        }
        continue;
      }

      const role = entry.message.role;
      let actor: "user" | "assistant" | "tool" | undefined;
      let field = "message";
      let visibleText = "";

      if (role === "user") {
        actor = "user";
        visibleText = extractVisibleBlocks(entry.message.content);
        if (isEchoOrInjectedUserText(visibleText)) {
          recordExcluded(audit, "auto_injected_or_empty_user");
          continue;
        }
      } else if (role === "assistant") {
        actor = "assistant";
        // Strictly visible text ONLY (excludes thinking blocks & toolCall raw args).
        visibleText = extractVisibleBlocks(entry.message.content);
        if (!visibleText.trim()) {
          recordExcluded(audit, "assistant_no_visible_text");
          continue;
        }
      } else if (role === "toolResult") {
        if (!includeToolSummaries) {
          recordExcluded(audit, "tool_summary_disabled");
          continue;
        }
        const summary = summarizeToolResult(entry.message);
        if (!summary) {
          recordExcluded(audit, "tool_echo_or_empty");
          continue;
        }
        actor = "tool";
        field = "tool_summary";
        visibleText = summary;
      } else {
        recordExcluded(audit, `excluded_role:${role ?? "unknown"}`);
        continue;
      }

      audit.parsed++;
      const san = sanitizeText(visibleText);
      if (!san.text.trim()) {
        recordExcluded(audit, "empty_after_redaction");
        continue;
      }

      const allowedProviders = spec.allowed_providers ?? manifest.default_allowed_providers;
      seq++;
      events.push({
        snapshot_id: manifest.snapshot_id,
        project_alias: manifest.project_alias,
        branch_id: spec.branch_id,
        session_alias: spec.session_alias,
        event_id: scopedEventId,
        parent_event_id: entry.parentId ? `${spec.session_alias}:${entry.parentId}` : null,
        sequence: seq,
        occurred_at: evIso,
        occurred_at_ms: Number.isFinite(evMs) ? evMs : 0,
        source: "session",
        source_group: "J",
        actor,
        field,
        source_revision: "r1",
        policy_revision: manifest.policy_revision,
        ...(allowedProviders ? { allowed_providers: allowedProviders } : {}),
        ...(spec.retention_until_ms !== undefined ? { retention_until_ms: spec.retention_until_ms } : {}),
        locator: `sess:${scopedEventId}`,
        state: "available",
        raw_text: san.text,
        redaction_count: san.redactions,
      });
      audit.included++;
    }
  }

  if (sessionsLoaded === 0) return { events, audit, coverage: "unavailable" };
  return { events, audit, coverage };
}
