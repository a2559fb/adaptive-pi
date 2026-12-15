import { UnknownResourceError, type FailureCategory } from "../errors.ts";
import type { FailureClassification } from "./provider-status.ts";

export interface ResourceFailureInfo {
  category: FailureCategory;
  statusCode?: number;
  observedAt: number;
  consecutiveFailures: number;
}

export interface ComputeResource {
  id: string;
  provider: string;
  model: string;
  revision?: string;
  effort?: string;
  harness: string;
  capabilities: {
    contextWindow: number;
    maxOutputTokens?: number;
    modalities: string[];
    toolCalling: boolean;
  };
  availability: {
    state: "available" | "degraded" | "offline";
    concurrencyLimit?: number;
    availableSlots?: number;
    recentFailure?: ResourceFailureInfo;
  };
  quota: {
    type: "token" | "request" | "subscription";
    remaining?: number;
    confidence: "exact" | "estimated" | "unknown";
  };
}

export interface ResourceRegistryOptions {
  now?: () => number;
  /** Cooldown after which transient degraded/offline state recovers to available if unpinned. */
  degradedCooldownMs?: number;
  /** Consecutive transient failures required to mark a resource degraded. */
  degradeThreshold?: number;
  /** Consecutive transient failures required to mark a resource temporarily offline. */
  offlineThreshold?: number;
}

interface HealthState {
  manualOffline: boolean;
  consecutiveFailures: number;
  lastFailure?: ResourceFailureInfo;
  recoveredAt?: number;
}

export function resourceId(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export function filterResourcesByAllowlist(
  resources: readonly ComputeResource[],
  allowlist: readonly string[] | undefined,
): ComputeResource[] {
  if (!allowlist || allowlist.length === 0) return resources.map((r) => structuredClone(r));
  const allowed = new Set(allowlist.map((id) => id.trim()).filter((id) => id.length > 0));
  if (allowed.size === 0) return resources.map((r) => structuredClone(r));
  return resources.filter((resource) => allowed.has(resource.id)).map((r) => structuredClone(r));
}

export class ResourceRegistry {
  readonly #resources = new Map<string, ComputeResource>();
  readonly #health = new Map<string, HealthState>();
  readonly #now: () => number;
  readonly #degradedCooldownMs: number;
  readonly #degradeThreshold: number;
  readonly #offlineThreshold: number;

  constructor(resources: readonly ComputeResource[] = [], options: ResourceRegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#degradedCooldownMs = options.degradedCooldownMs ?? 60_000;
    this.#degradeThreshold = options.degradeThreshold ?? 1;
    this.#offlineThreshold = options.offlineThreshold ?? 3;
    for (const resource of resources) this.register(resource);
  }

  register(resource: ComputeResource): void {
    if (!resource.id || this.#resources.has(resource.id)) {
      throw new Error(`Duplicate or invalid resource id: ${resource.id}`);
    }
    const copy = structuredClone(resource);
    this.#resources.set(copy.id, copy);
    this.#health.set(copy.id, {
      manualOffline: copy.availability.state === "offline",
      consecutiveFailures: 0,
    });
  }

  has(id: string): boolean {
    return this.#resources.has(id);
  }

  get(id: string): ComputeResource {
    const resource = this.#resources.get(id);
    if (!resource) throw new UnknownResourceError(id);
    return this.#project(resource);
  }

  list(): ComputeResource[] {
    return [...this.#resources.values()].map((resource) => this.#project(resource));
  }

  setState(id: string, state: ComputeResource["availability"]["state"]): void {
    const resource = this.#resources.get(id);
    if (!resource) throw new UnknownResourceError(id);
    resource.availability.state = state;
    const health = this.#health.get(id)!;
    health.manualOffline = state === "offline";
    if (state === "available") {
      health.consecutiveFailures = 0;
      delete health.lastFailure;
      health.recoveredAt = this.#now();
    }
  }

  recordSuccess(id: string): void {
    const resource = this.#resources.get(id);
    const health = this.#health.get(id);
    if (!resource || !health) return;
    health.consecutiveFailures = 0;
    delete health.lastFailure;
    health.recoveredAt = this.#now();
    if (!health.manualOffline) {
      resource.availability.state = "available";
    }
  }

  recordFailure(id: string, classification: FailureClassification): void {
    const resource = this.#resources.get(id);
    const health = this.#health.get(id);
    if (!resource || !health || !classification.affectsAvailability) return;

    const now = this.#now();
    health.consecutiveFailures += 1;
    health.lastFailure = {
      category: classification.category,
      ...(classification.statusCode === undefined ? {} : { statusCode: classification.statusCode }),
      observedAt: now,
      consecutiveFailures: health.consecutiveFailures,
    };

    if (classification.category === "auth_error" || classification.category === "protocol_error") {
      resource.availability.state = "offline";
    } else if (health.consecutiveFailures >= this.#offlineThreshold) {
      resource.availability.state = "offline";
    } else if (health.consecutiveFailures >= this.#degradeThreshold) {
      resource.availability.state = "degraded";
    }
  }

  #project(resource: ComputeResource): ComputeResource {
    const copy = structuredClone(resource);
    const health = this.#health.get(resource.id);
    if (!health) return copy;

    if (!health.manualOffline && health.lastFailure) {
      const elapsed = this.#now() - health.lastFailure.observedAt;
      const transient =
        health.lastFailure.category !== "auth_error" && health.lastFailure.category !== "protocol_error";
      if (transient && elapsed >= this.#degradedCooldownMs && copy.availability.state !== "available") {
        // Cooldown expired: allow probe request while still exposing the recent failure info.
        copy.availability.state = "degraded";
        if (elapsed >= this.#degradedCooldownMs * 2) {
          copy.availability.state = "available";
        }
      }
      copy.availability.recentFailure = { ...health.lastFailure };
    }
    return copy;
  }
}
