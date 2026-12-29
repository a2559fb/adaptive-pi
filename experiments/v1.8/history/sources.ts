import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../../../src/memory/provenance.ts";
import {
  computeFileSha256,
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
  return new Date(ms).toISOString();
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso || typeof iso !== "string") return NaN;
  return Date.parse(iso);
}

/**
 * Load source O: read-only raw observations strictly at or before `as_of_utc`.
 * v1.7 P0-A: real sqlite content revision, quarantine duplicate IDs and invalid timestamps,
 * fail-closed on malformed allowed_providers JSON.
 */
export function loadObservations(
  manifest: SourceManifest,
  options?: { authNowMs?: number },
): SourceLoadResult {
  const audit = createAuditCounter("O");
  const events: SourceEvent[] = [];
  const asOfMs = parseIsoMs(manifest.as_of_utc);
  const authNowMs = options?.authNowMs ?? Date.now();
  if (typeof authNowMs !== "number" || !Number.isFinite(authNowMs) || authNowMs < 0) {
    audit.notes.push("invalid_auth_clock");
    return { events, audit, coverage: "unavailable" };
  }
  if (!manifest.sqlite_path || !existsSync(manifest.sqlite_path)) {
    audit.notes.push("sqlite_path unavailable");
    return { events, audit, coverage: "unavailable" };
  }

  const dbSha = computeFileSha256(manifest.sqlite_path).slice(0, 16);
  const sourceRev = `obs-${dbSha}`;

  let db: DatabaseSync | undefined;
  let coverage: CoverageStatus = "complete";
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
        created_at: number | null;
        valid_until: number | null;
        session_id: string | null;
        allowed_providers: string | null;
      }>;

    audit.discovered = rows.length;
    const idCounts = new Map<string, number>();
    for (const row of rows) {
      if (typeof row.id === "string" && row.id.length > 0) {
        idCounts.set(row.id, (idCounts.get(row.id) ?? 0) + 1);
      }
    }
    const revokedEvents = new Set(manifest.revoked_event_ids ?? []);

    let seq = 0;
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id.length || (idCounts.get(row.id) ?? 0) > 1) {
        audit.incomplete++;
        coverage = "partial";
        audit.notes.push(`quarantined missing or duplicate observation id`);
        continue;
      }
      if (typeof row.created_at !== "number" || !Number.isFinite(row.created_at)) {
        audit.incomplete++;
        coverage = "partial";
        audit.notes.push(`quarantined observation with invalid timestamp: ${row.id}`);
        continue;
      }
      audit.authorized++;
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
      if (row.valid_until !== null && row.valid_until <= authNowMs) {
        audit.revoked_or_expired++;
        continue;
      }
      const { text, redactions } = sanitizeText(row.content);
      if (!text.trim()) {
        recordExcluded(audit, "empty_after_redaction");
        continue;
      }
      let allowedProviders: string[] | undefined = manifest.default_allowed_providers;
      if (row.allowed_providers !== null && row.allowed_providers !== undefined) {
        try {
          const parsed = JSON.parse(row.allowed_providers) as unknown;
          if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
            audit.incomplete++;
            coverage = "partial";
            audit.notes.push(`quarantined observation with invalid allowed_providers: ${row.id}`);
            continue;
          }
          allowedProviders = parsed;
        } catch {
          audit.incomplete++;
          coverage = "partial";
          audit.notes.push(`quarantined observation with malformed allowed_providers JSON: ${row.id}`);
          continue;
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
        source_revision: sourceRev,
        policy_revision: manifest.policy_revision,
        ...(allowedProviders !== undefined ? { allowed_providers: allowedProviders } : {}),
        ...(row.valid_until !== null ? { retention_until_ms: row.valid_until } : {}),
        locator: `obs:${row.id}`,
        state: "available",
        raw_text: text,
        redaction_count: redactions,
      });
      audit.included++;
    }
    return { events, audit, coverage };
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
 * v1.7 P0-A: computes git_ancestors_hash and quarantines commits/docs lacking valid timestamps.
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

  const ancestorList = git(["rev-list", "--topo-order", headFull]).trim();
  const gitAncestorsHash = createHash("sha256").update(ancestorList).digest("hex").slice(0, 16);

  let seq = 0;
  let coverage: CoverageStatus = "complete";
  for (const line of revLines) {
    const [sha, commitIso, subject] = line.split("\t");
    if (!sha) continue;
    const shortSha = sha.slice(0, 7);
    const commitMs = parseIsoMs(commitIso);
    audit.discovered++;
    if (!commitIso || !Number.isFinite(commitMs)) {
      audit.incomplete++;
      coverage = "partial";
      audit.notes.push(`quarantined commit with invalid timestamp: ${shortSha}`);
      continue;
    }
    audit.authorized++;
    if (excludedCommits.has(sha) || excludedCommits.has(shortSha)) {
      recordExcluded(audit, "excluded_commit");
      continue;
    }
    if (Number.isFinite(asOfMs) && commitMs > asOfMs) {
      recordExcluded(audit, "after_as_of");
      continue;
    }
    audit.parsed++;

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
        occurred_at_ms: commitMs,
        source: "git",
        source_group: "G",
        actor: "engineering",
        field: "commit_message",
        source_revision: shortSha,
        policy_revision: manifest.policy_revision,
        ...(manifest.default_allowed_providers !== undefined ? { allowed_providers: manifest.default_allowed_providers } : {}),
        locator: msgEventId,
        state: "available",
        raw_text: sanMsg.text,
        redaction_count: sanMsg.redactions,
      });
      audit.included++;
    }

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
        occurred_at_ms: commitMs,
        source: "git",
        source_group: "G",
        actor: "engineering",
        field: "diff_hunk",
        source_revision: shortSha,
        policy_revision: manifest.policy_revision,
        ...(manifest.default_allowed_providers !== undefined ? { allowed_providers: manifest.default_allowed_providers } : {}),
        locator: evId,
        state: "available",
        raw_text: san.text,
        redaction_count: san.redactions,
      });
      audit.included++;
    }
  }

  if (manifest.include_docs !== false) {
    let headIso = manifest.as_of_utc;
    try {
      headIso = git(["show", "--no-patch", "--format=%cI", headFull]).trim();
    } catch {
      // Keep as_of_utc fallback only if git metadata missing; validated below.
    }
    const headMs = parseIsoMs(headIso);
    if (!Number.isFinite(headMs)) {
      audit.incomplete++;
      coverage = "partial";
      audit.notes.push("quarantined docs: invalid head timestamp");
    } else {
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
            occurred_at_ms: headMs,
            source: "doc",
            source_group: "G",
            actor: "engineering",
            field: "doc_section",
            source_revision: headFull.slice(0, 7),
            policy_revision: manifest.policy_revision,
            ...(manifest.default_allowed_providers !== undefined ? { allowed_providers: manifest.default_allowed_providers } : {}),
            locator: evId,
            state: "available",
            raw_text: san.text,
            redaction_count: san.redactions,
          });
          audit.included++;
        });
      }
    }
  }

  return { events, audit, coverage, git_ancestors_hash: gitAncestorsHash };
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
 * v1.7 P0-A:
 * - Real file-content SHA-256 slice as `source_revision` (replaces fixed "r1").
 * - Quarantines ALL entries sharing a duplicate raw `id` (never silently overwrites).
 * - Quarantines reachable entries missing/invalid `timestamp` (never defaults to 0 / 1970).
 * - Enforces `excluded_leaves` during `parentId` walk.
 */
export function loadSessionHistory(
  manifest: SourceManifest,
  options?: { authNowMs?: number },
): SourceLoadResult {
  const audit = createAuditCounter("J");
  const events: SourceEvent[] = [];
  const asOfMs = parseIsoMs(manifest.as_of_utc);
  const authNowMs = options?.authNowMs ?? Date.now();
  if (typeof authNowMs !== "number" || !Number.isFinite(authNowMs) || authNowMs < 0) {
    audit.notes.push("invalid_auth_clock");
    return { events, audit, coverage: "unavailable" };
  }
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

    let rawBytes: Buffer;
    let rawLines: string[];
    try {
      rawBytes = readFileSync(spec.file_path);
      rawLines = rawBytes.toString("utf8").split("\n").filter((l) => l.trim());
    } catch {
      audit.failed++;
      coverage = "partial";
      audit.notes.push(`session read error: ${spec.session_alias}`);
      continue;
    }

    const sourceRevision = createHash("sha256").update(rawBytes).digest("hex").slice(0, 16);

    // Pass 1: parse and detect duplicate IDs before populating map.
    const parsedEntries: RawPiEntry[] = [];
    const idCounts = new Map<string, number>();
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
      parsedEntries.push(obj);
      if (typeof obj.id === "string" && obj.id.length > 0) {
        idCounts.set(obj.id, (idCounts.get(obj.id) ?? 0) + 1);
      }
    }

    const duplicateIds = new Set<string>();
    for (const [id, count] of idCounts.entries()) {
      if (count > 1) {
        duplicateIds.add(id);
        coverage = "partial";
        audit.notes.push(`quarantined duplicate event id in ${spec.session_alias}: ${id} (count=${count})`);
      }
    }

    const byId = new Map<string, RawPiEntry>();
    for (const obj of parsedEntries) {
      if (typeof obj.id !== "string" || obj.id.length === 0) {
        audit.incomplete++;
        coverage = "partial";
        continue;
      }
      if (duplicateIds.has(obj.id)) {
        audit.incomplete++;
        continue;
      }
      byId.set(obj.id, obj);
    }

    const excludedLeaves = new Set(spec.excluded_leaves ?? []);

    if (!spec.allowed_leaf_id || duplicateIds.has(spec.allowed_leaf_id) || excludedLeaves.has(spec.allowed_leaf_id) || !byId.has(spec.allowed_leaf_id)) {
      audit.incomplete += totalRawEntries;
      coverage = "partial";
      audit.notes.push(`branch leaf unresolved or excluded for ${spec.session_alias}: ${spec.allowed_leaf_id}`);
      continue;
    }

    const chain: RawPiEntry[] = [];
    const visited = new Set<string>();
    let curId: string | null | undefined = spec.allowed_leaf_id;
    let chainBroken = false;
    while (curId !== null && curId !== undefined) {
      if (visited.has(curId) || duplicateIds.has(curId) || excludedLeaves.has(curId)) {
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
      audit.notes.push(`broken, cyclic, duplicate, or excluded parentId chain in ${spec.session_alias}`);
      continue;
    }

    chain.reverse();
    const unreachableCount = Math.max(0, totalRawEntries - chain.length - [...idCounts.values()].filter((c) => c > 1).reduce((a, b) => a + b, 0));
    if (unreachableCount > 0) {
      recordExcluded(audit, "unreachable_or_abandoned_branch", unreachableCount);
    }

    sessionsLoaded++;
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
      if (!entry.timestamp || !Number.isFinite(evMs)) {
        audit.incomplete++;
        coverage = "partial";
        audit.notes.push(`quarantined missing or invalid timestamp in ${scopedEventId}`);
        continue;
      }
      const evIso = entry.timestamp;

      if (revokedEvents.has(eid) || revokedEvents.has(scopedEventId)) {
        audit.revoked_or_expired++;
        continue;
      }
      if (spec.retention_until_ms !== undefined && spec.retention_until_ms <= authNowMs) {
        audit.revoked_or_expired++;
        continue;
      }
      if (Number.isFinite(asOfMs) && evMs > asOfMs) {
        recordExcluded(audit, "after_as_of");
        continue;
      }
      audit.authorized++;

      if (entry.type !== "message" || !entry.message) {
        if (entry.type === "compaction") {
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

      const allowedProviders =
        spec.allowed_providers !== undefined ? spec.allowed_providers : manifest.default_allowed_providers;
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
        occurred_at_ms: evMs,
        source: "session",
        source_group: "J",
        actor,
        field,
        source_revision: sourceRevision,
        policy_revision: manifest.policy_revision,
        ...(allowedProviders !== undefined ? { allowed_providers: allowedProviders } : {}),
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
