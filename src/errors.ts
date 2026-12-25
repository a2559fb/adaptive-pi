export type FailureCategory =
  | "rate_limit"
  | "network_error"
  | "protocol_error"
  | "auth_error"
  | "provider_error"
  | "timeout"
  | "cancelled"
  | "budget_exceeded"
  | "permission_denied"
  | "control_conflict"
  | "model_error"
  | "unknown";

export class RuntimeError extends Error {
  readonly code: string;
  readonly category?: FailureCategory;

  constructor(code: string, message: string, category?: FailureCategory) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    if (category !== undefined) this.category = category;
  }
}

export class UnknownResourceError extends RuntimeError {
  constructor(resourceId: string, hint?: string) {
    super(
      "unknown_resource",
      hint
        ? `Unknown or unauthorized resource: ${resourceId} (${hint})`
        : `Unknown or unauthorized resource: ${resourceId}`,
      "permission_denied",
    );
  }
}

export class ResourceUnavailableError extends RuntimeError {
  constructor(resourceId: string, reason?: string) {
    super(
      "resource_unavailable",
      reason ? `Resource is offline (${resourceId}): ${reason}` : `Resource is offline: ${resourceId}`,
      "provider_error",
    );
  }
}

export class BudgetExceededError extends RuntimeError {
  constructor(limit: string) {
    super("budget_exceeded", `Runtime hard budget exceeded: ${limit}`, "budget_exceeded");
  }
}

export class ConcurrencyLimitError extends RuntimeError {
  constructor(limit: number) {
    super("concurrency_limit", `Runtime concurrency limit reached: ${limit}`, "budget_exceeded");
  }
}

export class AgentNotFoundError extends RuntimeError {
  constructor(agentId: string) {
    super("agent_not_found", `Unknown agent: ${agentId}`);
  }
}

export class PermissionError extends RuntimeError {
  constructor(message: string) {
    super("permission_denied", message, "permission_denied");
  }
}

export class ControlConflictError extends RuntimeError {
  constructor(message: string) {
    super("control_conflict", message, "control_conflict");
  }
}

export class CancelledError extends RuntimeError {
  constructor(message = "Operation cancelled") {
    super("cancelled", message, "cancelled");
  }
}

export class TimeoutError extends RuntimeError {
  constructor(timeoutMs: number) {
    super("timeout", `Operation timed out after ${timeoutMs}ms`, "timeout");
  }
}

export class ProviderError extends RuntimeError {
  readonly statusCode?: number;

  constructor(message: string, options?: { category?: FailureCategory; statusCode?: number }) {
    super("provider_error", message, options?.category ?? "provider_error");
    if (options?.statusCode !== undefined) this.statusCode = options.statusCode;
  }
}

export class MemoryAuthorityError extends RuntimeError {
  constructor(message: string) {
    super("memory_authority_denied", message, "permission_denied");
  }
}
