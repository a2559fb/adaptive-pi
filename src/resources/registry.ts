import { UnknownResourceError } from "../errors.ts";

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
  };
  quota: {
    type: "token" | "request" | "subscription";
    remaining?: number;
    confidence: "exact" | "estimated" | "unknown";
  };
}

export function resourceId(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export class ResourceRegistry {
  readonly #resources = new Map<string, ComputeResource>();

  constructor(resources: readonly ComputeResource[] = []) {
    for (const resource of resources) this.register(resource);
  }

  register(resource: ComputeResource): void {
    if (!resource.id || this.#resources.has(resource.id)) {
      throw new Error(`Duplicate or invalid resource id: ${resource.id}`);
    }
    this.#resources.set(resource.id, structuredClone(resource));
  }

  get(id: string): ComputeResource {
    const resource = this.#resources.get(id);
    if (!resource) throw new UnknownResourceError(id);
    return structuredClone(resource);
  }

  list(): ComputeResource[] {
    return [...this.#resources.values()].map((resource) => structuredClone(resource));
  }
}
