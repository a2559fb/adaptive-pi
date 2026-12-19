import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PermissionError } from "../errors.ts";

/**
 * Resolve a safe relative workspace file (no traversal/absolute path, no symlink).
 * Shared by PeerSnapshot and v1.2 bounded inference frames.
 */
export function resolveSafeWorkspaceFile(cwd: string, name: string): string {
  if (typeof name !== "string" || !safeRelative(name)) {
    throw new PermissionError("Invalid workspace-relative file path");
  }
  const root = realpathSync(cwd);
  const path = join(root, name);
  try {
    if (realpathSync(path) !== path || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
      throw new PermissionError("Invalid workspace-relative file path");
    }
  } catch (error) {
    if (error instanceof PermissionError) throw error;
    throw new PermissionError(`Workspace file is unavailable: ${name}`);
  }
  return path;
}

// Only public fixture files are supplied. Do not copy the whole workspace (logs, .git, answers).
export class PeerSnapshot {
  readonly #files = new Map<string, Buffer>();

  constructor(cwd: string, manifest: Record<string, string>) {
    const root = realpathSync(cwd);
    for (const [name, digest] of Object.entries(manifest)) {
      const path = resolveSafeWorkspaceFile(root, name);
      const content = readFileSync(path);
      if (createHash("sha256").update(content).digest("hex") !== digest) {
        throw new PermissionError("Corrupt peer snapshot");
      }
      this.#files.set(name, content);
    }
  }

  materialize(): string {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-snapshot-"));
    try {
      for (const [name, content] of this.#files) {
        const path = join(dir, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, { mode: 0o400, flag: "wx" });
      }
      return dir;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
}

function safeRelative(name: string): boolean {
  return name.split("/").every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part));
}

export function peerPathAllowed(value: unknown): boolean {
  return value === undefined || value === "." || (typeof value === "string" && safeRelative(value.replace(/^\.\//, "")));
}
