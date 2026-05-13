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
  const code = inferProviderErrorCode(error);

  return createProviderError({
    providerId,
    code,
    message,
    cause: error,
  });
}

function inferProviderErrorCode(error: unknown): NormalizedProviderErrorCode {
  if (isAbortError(error) || isTimeoutError(error)) {
    return "TIMEOUT";
  }

  return "UNKNOWN";
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown) {
  return error instanceof Error && /\b(timeout|timed out)\b/i.test(error.message);
}
