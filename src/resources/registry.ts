import { UnknownResourceError, type FailureCategory } from "../errors.ts";
import type { FailureClassification } from "./provider-status.ts";

export interface ResourceFailureInfo {
  category: FailureCategory;
  statusCode?: number;
  observedAt: number;
  consecutiveFailures: number;
}

export interface ResourceLatencyInfo {
  p50Ms?: number;
  p90Ms?: number;
  sampleSize: number;
  source?: "observed" | "configured";
  simulated?: boolean;
}

export interface ResourceCostInfo {
  basis: string;
  estimated: boolean;
  simulated?: boolean;
  inputPer1MUsd?: number;
  outputPer1MUsd?: number;
  cacheReadPer1MUsd?: number;
  cacheWritePer1MUsd?: number;
}

export type ResourceQuotaStatus = "abundant" | "limited" | "scarce" | "exhausted" | "unknown";

export interface ComputeResource {
  id: string;
  provider: string;
  model: string;
  revision?: string;
  effort?: string;
  supportedEfforts?: string[];
  harness: string;
  capabilities: {
    contextWindow: number;
    maxOutputTokens?: number;
    modalities: string[];
    toolCalling: boolean;
  };
  toolCapabilities?: string[];
  availability: {
    state: "available" | "degraded" | "offline";
    concurrencyLimit?: number;
    availableSlots?: number;
    recentFailure?: ResourceFailureInfo;
  };
  quota: {
    type: "token" | "request" | "subscription";
    status?: ResourceQuotaStatus;
    remaining?: number;
    confidence: "exact" | "estimated" | "unknown";
    simulated?: boolean;
  };
  latency?: ResourceLatencyInfo;
  cost?: ResourceCostInfo;
  notes?: string;
}

export interface ResourceMetadataOverride {
  revision?: string;
  supportedEfforts?: string[];
  toolCapabilities?: string[];
  quota?: Partial<ComputeResource["quota"]>;
  latency?: ResourceLatencyInfo;
  cost?: ResourceCostInfo;
  notes?: string;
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

const MAX_LATENCY_SAMPLES = 200;

function latencyPercentile(sorted: readonly number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

export function applyResourceMetadataOverrides(
  resources: readonly ComputeResource[],
  overrides: Readonly<Record<string, ResourceMetadataOverride>> | undefined,
): ComputeResource[] {
  if (!overrides) return resources.map((r) => structuredClone(r));
  return resources.map((resource) => {
    const copy = structuredClone(resource);
    const patch = overrides[resource.id];
    if (!patch) return copy;
    if (patch.revision !== undefined) copy.revision = patch.revision;
    if (patch.supportedEfforts !== undefined) copy.supportedEfforts = [...patch.supportedEfforts];
    if (patch.toolCapabilities !== undefined) copy.toolCapabilities = [...patch.toolCapabilities];
    if (patch.quota !== undefined) {
      copy.quota = { ...copy.quota, ...patch.quota };
    }
    if (patch.latency !== undefined) {
      copy.latency = { ...patch.latency };
    }
    if (patch.cost !== undefined) {
      copy.cost = { ...patch.cost };
    }
    if (patch.notes !== undefined) copy.notes = patch.notes;
    return copy;
  });
}

export function stripToMinimalResource(resource: ComputeResource): ComputeResource {
  const copy = structuredClone(resource);
  delete copy.supportedEfforts;
  delete copy.toolCapabilities;
  delete copy.latency;
  delete copy.cost;
  delete copy.notes;
  copy.quota = { type: copy.quota.type, confidence: "unknown" };
  return copy;
}

export class ResourceRegistry {
  readonly #resources = new Map<string, ComputeResource>();
  readonly #health = new Map<string, HealthState>();
  readonly #latencySamples = new Map<string, number[]>();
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

  unregister(id: string): boolean {
    const removed = this.#resources.delete(id);
    this.#health.delete(id);
    this.#latencySamples.delete(id);
    return removed;
  }

  get(id: string): ComputeResource {
    const resource = this.#resources.get(id);
    if (!resource) {
      let hint: string | undefined;
      if (!id.includes("/")) {
        const lower = id.toLowerCase();
        const matches = [...this.#resources.values()]
          .filter((r) => r.model === id || r.model.toLowerCase() === lower)
          .map((r) => `'${r.id}'`);
        if (matches.length > 0) {
          hint = `did you mean ${matches.join(" or ")}?`;
        }
      }
      throw new UnknownResourceError(id, hint);
    }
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

  recordLatency(id: string, durationMs: number | undefined): void {
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return;
    if (!this.#resources.has(id)) return;
    let list = this.#latencySamples.get(id);
    if (!list) {
      list = [];
      this.#latencySamples.set(id, list);
    }
    list.push(Math.round(durationMs));
    if (list.length > MAX_LATENCY_SAMPLES) {
      list.splice(0, list.length - MAX_LATENCY_SAMPLES);
    }
  }

  hydrateLatencies(samplesByResource: ReadonlyMap<string, readonly number[]>): void {
    for (const [id, samples] of samplesByResource) {
      if (!this.#resources.has(id)) continue;
      for (const sample of samples) {
        this.recordLatency(id, sample);
      }
    }
  }

  recordSuccess(id: string, durationMs?: number): void {
    const resource = this.#resources.get(id);
    const health = this.#health.get(id);
    if (!resource || !health) return;
    health.consecutiveFailures = 0;
    delete health.lastFailure;
    health.recoveredAt = this.#now();
    if (!health.manualOffline) {
      resource.availability.state = "available";
    }
    if (durationMs !== undefined) {
      this.recordLatency(id, durationMs);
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
    if (health) {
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
    }

    // Project real observed latency (p50/p90/sampleSize) unless an explicit simulated latency was configured.
    const samples = this.#latencySamples.get(resource.id);
    if (!copy.latency?.simulated && samples && samples.length > 0) {
      const sorted = [...samples].sort((a, b) => a - b);
      const p50Ms = latencyPercentile(sorted, 0.5);
      const p90Ms = latencyPercentile(sorted, 0.9);
      copy.latency = {
        ...(p50Ms === undefined ? {} : { p50Ms }),
        ...(p90Ms === undefined ? {} : { p90Ms }),
        sampleSize: sorted.length,
        source: "observed",
      };
    }

    return copy;
  }
}
