export class RuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class UnknownResourceError extends RuntimeError {
  constructor(resourceId: string) {
    super("unknown_resource", `Unknown or unauthorized resource: ${resourceId}`);
  }
}

export class ResourceUnavailableError extends RuntimeError {
  constructor(resourceId: string) {
    super("resource_unavailable", `Resource is offline: ${resourceId}`);
  }
}

export class BudgetExceededError extends RuntimeError {
  constructor(limit: string) {
    super("budget_exceeded", `Runtime hard budget exceeded: ${limit}`);
  }
}

export class ConcurrencyLimitError extends RuntimeError {
  constructor(limit: number) {
    super("concurrency_limit", `Runtime concurrency limit reached: ${limit}`);
  }
}

export class AgentNotFoundError extends RuntimeError {
  constructor(agentId: string) {
    super("agent_not_found", `Unknown agent: ${agentId}`);
  }
}

export class PermissionError extends RuntimeError {
  constructor(message: string) {
    super("permission_denied", message);
  }
}

export class CancelledError extends RuntimeError {
  constructor(message = "Operation cancelled") {
    super("cancelled", message);
  }
}

export class TimeoutError extends RuntimeError {
  constructor(timeoutMs: number) {
    super("timeout", `Operation timed out after ${timeoutMs}ms`);
  }
}

export class ProviderError extends RuntimeError {
  constructor(message: string) {
    super("provider_error", message);
  }
}
