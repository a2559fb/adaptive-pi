import { readFileSync } from "node:fs";
import { RuntimeError } from "./errors.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

export function envInteger(name: string, fallback: number, minimum: number, env: Environment = process.env): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new RuntimeError("invalid_config", `${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RuntimeError("invalid_config", `${name} must be an integer >= ${minimum}`);
  }
  return value;
}

export function envPositiveNumber(name: string, env: Environment = process.env): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RuntimeError("invalid_config", `${name} must be a positive number`);
  }
  return value;
}

/** Read again at each authorization boundary: a launch-time list is not a lease. */
export function envAllowedResources(env: Environment = process.env): string[] | undefined {
  const ids = env.ADAPTIVE_PI_ALLOWED_RESOURCES?.split(",").map(s => s.trim()).filter(Boolean);
  return ids?.length ? ids : undefined;
}

export function parseJsonObjectEnv<T>(name: string, env: Environment = process.env): Record<string, T> | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  let text = raw;
  if (raw.startsWith("@")) {
    try {
      text = readFileSync(raw.slice(1), "utf8");
    } catch (error) {
      throw new RuntimeError("invalid_config", `${name} file could not be read: ${String(error)}`);
    }
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("expected JSON object");
    }
    return parsed as Record<string, T>;
  } catch (error) {
    throw new RuntimeError("invalid_config", `${name} must be a valid JSON object: ${String(error)}`);
  }
}
