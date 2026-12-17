import {
  BudgetExceededError,
  CancelledError,
  ConcurrencyLimitError,
  ControlConflictError,
  PermissionError,
  ProviderError,
  RuntimeError,
  TimeoutError,
  type FailureCategory,
} from "../errors.ts";

export interface FailureClassification {
  category: FailureCategory;
  retryable: boolean;
  affectsAvailability: boolean;
  statusCode?: number;
}

const HTTP_STATUS_RE = /(?:\b(?:http\s*|status(?:\s*code)?[:=\s]+)|api\s+error\s*\()([45]\d{2})\b/i;

export function extractHttpStatus(message: string): number | undefined {
  const match = HTTP_STATUS_RE.exec(message);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) ? parsed : undefined;
}

/**
 * Classifies runtime and provider failures so infrastructure/protocol/rate-limit
 * issues are never conflated with model task-solving capability (DESIGN §6.3, §20.3).
 */
export function classifyFailure(error: unknown): FailureClassification {
  if (error instanceof TimeoutError) {
    return { category: "timeout", retryable: true, affectsAvailability: false };
  }
  if (error instanceof CancelledError) {
    return { category: "cancelled", retryable: false, affectsAvailability: false };
  }
  if (error instanceof BudgetExceededError || error instanceof ConcurrencyLimitError) {
    return { category: "budget_exceeded", retryable: false, affectsAvailability: false };
  }
  if (error instanceof PermissionError) {
    return { category: "permission_denied", retryable: false, affectsAvailability: false };
  }
  if (error instanceof ControlConflictError) {
    return { category: "control_conflict", retryable: false, affectsAvailability: false };
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  const statusCode =
    error instanceof ProviderError && error.statusCode !== undefined
      ? error.statusCode
      : extractHttpStatus(message);

  if (error instanceof RuntimeError && error.category && error.category !== "provider_error") {
    return {
      category: error.category,
      retryable: error.category === "rate_limit" || error.category === "network_error",
      affectsAvailability:
        error.category === "rate_limit" ||
        error.category === "network_error" ||
        error.category === "protocol_error" ||
        error.category === "auth_error",
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  const lower = message.toLowerCase();

  if (
    statusCode === 429 ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota exceeded") ||
    lower.includes("overloaded")
  ) {
    return {
      category: "rate_limit",
      retryable: true,
      affectsAvailability: true,
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication") ||
    lower.includes("forbidden")
  ) {
    return {
      category: "auth_error",
      retryable: false,
      affectsAvailability: true,
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  if (
    statusCode === 404 ||
    statusCode === 405 ||
    statusCode === 400 ||
    statusCode === 422 ||
    lower.includes("unsupported protocol") ||
    lower.includes("not found") ||
    lower.includes("invalid_request_error") ||
    lower.includes("unknown model")
  ) {
    return {
      category: "protocol_error",
      retryable: false,
      affectsAvailability: true,
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  if (
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("enotfound") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("network")
  ) {
    return {
      category: "network_error",
      retryable: true,
      affectsAvailability: true,
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  if (
    (statusCode !== undefined && statusCode >= 500) ||
    error instanceof ProviderError ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("no_available_workers") ||
    lower.includes("internal server error")
  ) {
    return {
      category: "provider_error",
      retryable: true,
      affectsAvailability: true,
      ...(statusCode === undefined ? {} : { statusCode }),
    };
  }

  return {
    category: "unknown",
    retryable: false,
    affectsAvailability: false,
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}
