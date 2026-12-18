import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PermissionError } from "../errors.ts";

// Only public fixture files are supplied. Do not copy the whole workspace (logs, .git, answers).
export class PeerSnapshot {
  readonly #files = new Map<string, Buffer>();

  constructor(cwd: string, manifest: Record<string, string>) {
    const root = realpathSync(cwd);
    for (const [name, digest] of Object.entries(manifest)) {
      const path = join(root, name);
      if (!safeRelative(name) || realpathSync(path) !== path || !lstatSync(path).isFile()) {
        throw new PermissionError("Invalid peer snapshot path");
      }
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
