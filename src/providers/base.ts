import { NormalizedProviderError } from "../core/types.js";
import type { NormalizedProviderErrorCode } from "../core/types.js";

export type {
  ModelInfo,
  NormalizedChatRequest,
  NormalizedChatResponse,
  PolicyDecision,
  ProviderAdapter,
  ProviderCapability,
  ProviderState,
  RouteRequest,
  UsageInfo,
} from "../core/types.js";
export { NormalizedProviderError } from "../core/types.js";

const retryableCodes = new Set<NormalizedProviderErrorCode>([
  "RATE_LIMIT",
  "TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "UNKNOWN",
]);

export function createProviderError(options: {
  readonly providerId: string;
  readonly code: NormalizedProviderErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}) {
  return new NormalizedProviderError({
    ...options,
    retryable: options.retryable ?? retryableCodes.has(options.code),
  });
}

export function normalizeProviderError(providerId: string, error: unknown) {
  if (error instanceof NormalizedProviderError) {
    return error;
  }

  const message = error instanceof Error ? error.message : "Provider request failed";
  const statusCode = readStatusCode(error);
  const code = inferProviderErrorCode(error, message, statusCode);

  return createProviderError({
    providerId,
    code,
    message,
    ...(statusCode !== undefined ? { statusCode } : {}),
    cause: error,
  });
}

function inferProviderErrorCode(error: unknown, message: string, statusCode: number | undefined): NormalizedProviderErrorCode {
  if (statusCode === 429) {
    return "RATE_LIMIT";
  }

  if (statusCode === 402) {
    return "QUOTA_EXCEEDED";
  }

  if (/\b(rate limit|too many requests)\b/i.test(message)) {
    return "RATE_LIMIT";
  }

  if (/\b(quota|insufficient credits|payment required)\b/i.test(message)) {
    return "QUOTA_EXCEEDED";
  }

  if (isAbortError(error) || isTimeoutError(message)) {
    return "TIMEOUT";
  }

  return "UNKNOWN";
}

function readStatusCode(error: unknown) {
  if (!isRecord(error)) {
    return undefined;
  }

  const statusCode = error.statusCode ?? error.status;
  return typeof statusCode === "number" && Number.isInteger(statusCode) ? statusCode : undefined;
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(message: string) {
  return /\b(timeout|timed out)\b/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
