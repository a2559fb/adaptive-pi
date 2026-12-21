import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { discoverAndLoadExtensions, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url));

function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      out.push(relative(root, p) + (entry.isDirectory() ? "/" : ""));
      if (entry.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}

it("v1.5.1 E17: unsafe daily XDG cache inside workspace produces zero extension writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "field-unsafe-"));
  const cwd = join(root, "repo");
  const xdg = join(root, "xdg");
  mkdirSync(cwd); mkdirSync(xdg);
  writeFileSync(join(cwd, "README.md"), "user file\n");
  const before = tree(cwd);
  const env: Record<string, string> = {
    ADAPTIVE_PI_MODE: "daily",
    XDG_CONFIG_HOME: join(xdg, "config"), XDG_DATA_HOME: join(xdg, "data"),
    XDG_STATE_HOME: join(xdg, "state"), XDG_CACHE_HOME: join(cwd, "cache-inside-workspace"),
    ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "1",
    ADAPTIVE_PI_COMPUTE_MODE: "full",
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  try {
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0]!;
    const flash = { id: "flash", name: "Flash", provider: "demo", api: "openai-completions",
      baseUrl: "http://localhost", input: ["text"], reasoning: true, contextWindow: 32_000,
      maxTokens: 2_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<any>;
    const ctx = { cwd, signal: undefined, model: flash, thinkingLevel: "medium", scopedModels: [],
      modelRegistry: { getAvailable: () => [flash] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "unsafe-session" } } as unknown as ExtensionToolContext;
    const handler = extension.handlers.get("message_end")![0]!;
    await handler({ type: "message_end", message: { role: "assistant", provider: "demo",
      model: "flash", stopReason: "stop", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
      durationMs: 10, timestamp: Date.now() } }, ctx);
    assert.deepEqual(tree(cwd), before);
    // No runtime products were created in the repository either.
    for (const name of [".adaptive-pi", "cache-inside-workspace", "trace.jsonl", "memory.sqlite"]) {
      assert.equal(before.includes(name), false);
      assert.equal(existsCheck(join(cwd, name)), false, name);
    }
  } finally {
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function existsCheck(path: string): boolean {
  try { readdirSync(path); return true; } catch { return false; }
}
