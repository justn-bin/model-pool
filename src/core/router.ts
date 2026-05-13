import type { AllowedProviderId, ModelPoolConfig } from "../config/index.js";
import type { ProviderStateInput, RequestLogInput, RetryAfterSource } from "../ledger/index.js";
import { normalizeProviderError } from "../providers/base.js";
import { createRouteExplain } from "./explain.js";
import type { RouteExplain, RouteExplainEvent } from "./explain.js";
import { eligibleScoredCandidates, scorePolicyCandidates } from "./scoring.js";
import type { RouteHealthSnapshot } from "./scoring.js";
import { NormalizedProviderError } from "./types.js";
import type {
  NormalizedChatRequest,
  NormalizedChatResponse,
  NormalizedProviderErrorCode,
  ProviderAdapter,
  ProviderCapability,
} from "./types.js";
import { selectPolicyCandidates } from "./policy.js";
import type { PrivacyClass, ProviderPolicyState, RouteProfile } from "./policy.js";
import type { ModelPoolRouteGroup } from "./routeGroups.js";

export interface RouterLedger {
  logRequest(input: RequestLogInput): unknown;
  recordProviderState(input: ProviderStateInput): unknown;
  getProviderStates?(): readonly LedgerProviderStateSnapshot[];
  getRouteHealth?(): readonly RouteHealthSnapshot[];
}

export interface LedgerProviderStateSnapshot {
  readonly provider: AllowedProviderId;
  readonly state: string;
  readonly cooldown_until: string | null;
  readonly error_code: NormalizedProviderErrorCode | null;
}

export interface RouteChatOptions {
  readonly config: ModelPoolConfig;
  readonly providers: Partial<Record<AllowedProviderId, ProviderAdapter>>;
  readonly request: NormalizedChatRequest;
  readonly ledger?: RouterLedger;
  readonly profileName?: string;
  readonly profileBehavior?: RouteProfile;
  readonly routeGroup?: ModelPoolRouteGroup;
  readonly privacy?: PrivacyClass;
  readonly exactModel?: boolean;
  readonly requestedModel?: string;
  readonly equivalentModelAliases?: Readonly<Record<string, readonly string[]>>;
  readonly requiredCapabilities?: readonly ProviderCapability[];
  readonly providerState?: Partial<Record<AllowedProviderId, ProviderPolicyState>>;
  readonly allowRemoteProvidersForPrivate?: readonly AllowedProviderId[];
  readonly task?: string;
  readonly now?: Date;
  readonly signal?: AbortSignal;
}

export interface RouteChatResult {
  readonly response: NormalizedChatResponse;
  readonly explain: RouteExplain;
}

export class RouteError extends Error {
  public readonly name = "RouteError";
  public readonly explain: RouteExplain;

  public constructor(message: string, explain: RouteExplain) {
    super(message);
    this.explain = explain;
  }
}

const fallbackableCodes = new Set<NormalizedProviderErrorCode>([
  "RATE_LIMIT",
  "QUOTA_EXCEEDED",
  "TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "MALFORMED_RESPONSE",
  "UNKNOWN",
]);

export async function routeChat(options: RouteChatOptions): Promise<RouteChatResult> {
  const now = options.now ?? new Date();
  const profileName = options.profileName ?? options.config.routing.defaultProfile;
  const task = options.task ?? "chat";
  const routeGroup = options.routeGroup ?? (options.profileBehavior === "fast" ? "fast" : "free");
  const providerState = mergeProviderState(options.providerState, options.ledger?.getProviderStates?.(), now);
  const requestedModel = options.requestedModel ?? (options.exactModel === false ? undefined : options.request.model);
  const policySelection = selectPolicyCandidates({
    config: options.config,
    profileName,
    ...(options.profileBehavior ? { profileBehavior: options.profileBehavior } : routeGroup !== "free" ? { profileBehavior: routeGroup } : {}),
    ...(options.privacy ? { privacy: options.privacy } : {}),
    ...(options.exactModel !== undefined ? { exactModel: options.exactModel } : {}),
    ...(requestedModel ? { requestedModel } : {}),
    ...(options.equivalentModelAliases ? { equivalentModelAliases: options.equivalentModelAliases } : {}),
    ...(options.requiredCapabilities ? { requiredCapabilities: options.requiredCapabilities } : {}),
    providerState,
    ...(options.allowRemoteProvidersForPrivate ? { allowRemoteProvidersForPrivate: options.allowRemoteProvidersForPrivate } : {}),
    now,
  });
  const routeHealth = options.ledger?.getRouteHealth?.();
  const scoredCandidates = scorePolicyCandidates(policySelection.candidates, {
    routeGroup,
    ...(routeHealth ? { routeHealth } : {}),
    privacy: policySelection.privacy,
    now,
  });
  const events: RouteExplainEvent[] = blockedEvents(scoredCandidates);
  const eligibleCandidates = eligibleScoredCandidates(scoredCandidates).filter((candidate) => {
    const provider = options.providers[candidate.providerId];
    if (provider) {
      return true;
    }

    events.push({
      type: "blocked",
      providerId: candidate.providerId,
      ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
      code: "PROVIDER_UNAVAILABLE",
      message: `${candidate.providerId} has no provider adapter registered`,
    });
    return false;
  });
  const canFallback = canFallbackForRequest(options, policySelection.exactModel);
  const maxAttempts = Math.min(options.config.routing.maxAttempts, canFallback ? eligibleCandidates.length : Math.min(eligibleCandidates.length, 1));
  const attemptedCandidates = eligibleCandidates.slice(0, maxAttempts);
  let lastError: NormalizedProviderError | undefined;

  for (let attemptIndex = 0; attemptIndex < attemptedCandidates.length; attemptIndex += 1) {
    const candidate = attemptedCandidates[attemptIndex];
    if (!candidate) {
      continue;
    }
    const provider = options.providers[candidate.providerId];
    if (!provider || !candidate.modelId) {
      continue;
    }

    const startedAt = Date.now();
    const routedRequest: NormalizedChatRequest = {
      ...options.request,
      model: candidate.modelId,
    };

    events.push({
      type: "attempt",
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      message: `Attempting ${candidate.providerId}/${candidate.modelId}`,
    });

    try {
      const response = await provider.chat(routedRequest, options.signal ? { signal: options.signal } : undefined);
      const validatedResponse = validateResponse(candidate.providerId, candidate.modelId, response);
      const explain = createRouteExplain({
        profileName: policySelection.profileName,
        privacy: policySelection.privacy,
        exactModel: policySelection.exactModel,
        selected: { providerId: candidate.providerId, modelId: candidate.modelId },
        candidates: scoredCandidates,
        events: [
          ...events,
          {
            type: "selected",
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            message: `Selected ${candidate.providerId}/${candidate.modelId}`,
          },
        ],
      });

      options.ledger?.logRequest({
        provider: candidate.providerId,
        model: candidate.modelId,
        profile: policySelection.profileName,
        task,
        sensitivity: policySelection.privacy,
        success: true,
        latencyMs: elapsedMs(startedAt),
        usage: validatedResponse.usage,
        userVisibleReason: `Selected ${candidate.providerId}/${candidate.modelId}`,
      });
      options.ledger?.recordProviderState({
        provider: candidate.providerId,
        state: "available",
        model: candidate.modelId,
        profile: policySelection.profileName,
        task,
        sensitivity: policySelection.privacy,
        userVisibleReason: `${candidate.providerId} completed the routed request`,
      });

      return { response: validatedResponse, explain };
    } catch (error) {
      const normalized = normalizeRouteError(candidate.providerId, error);
      lastError = normalized;
      const cooldown = readCooldown(normalized, now);
      const nextCandidate = attemptedCandidates[attemptIndex + 1];
      const fallbackTarget = canFallback && fallbackableCodes.has(normalized.code) ? nextCandidate?.providerId : undefined;
      const userVisibleReason = fallbackTarget
        ? `${candidate.providerId} failed with ${normalized.code}; falling back to ${fallbackTarget}.`
        : `${candidate.providerId} failed with ${normalized.code}; no fallback is allowed.`;

      events.push({
        type: fallbackTarget ? "fallback" : "failed",
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        code: normalized.code,
        message: userVisibleReason,
        metadata: {
          retryable: normalized.retryable,
          ...(cooldown.cooldownUntil ? { cooldownUntil: cooldown.cooldownUntil.toISOString() } : {}),
          ...(fallbackTarget ? { fallbackTarget } : {}),
        },
      });

      options.ledger?.logRequest({
        provider: candidate.providerId,
        model: candidate.modelId,
        profile: policySelection.profileName,
        task,
        sensitivity: policySelection.privacy,
        success: false,
        errorCode: normalized.code,
        latencyMs: elapsedMs(startedAt),
        ...(cooldown.cooldownUntil ? { cooldownUntil: cooldown.cooldownUntil } : {}),
        retryAfterSource: cooldown.source,
        ...(fallbackTarget ? { fallbackTarget } : {}),
        userVisibleReason,
      });
      options.ledger?.recordProviderState({
        provider: candidate.providerId,
        state: ledgerStateForError(normalized.code, Boolean(cooldown.cooldownUntil)),
        model: candidate.modelId,
        profile: policySelection.profileName,
        task,
        sensitivity: policySelection.privacy,
        errorCode: normalized.code,
        ...(cooldown.cooldownUntil ? { cooldownUntil: cooldown.cooldownUntil } : {}),
        retryAfterSource: cooldown.source,
        ...(fallbackTarget ? { fallbackTarget } : {}),
        userVisibleReason,
      });

      if (!fallbackTarget || !fallbackableCodes.has(normalized.code)) {
        break;
      }
    }
  }

  const explain = createRouteExplain({
    profileName: policySelection.profileName,
    privacy: policySelection.privacy,
    exactModel: policySelection.exactModel,
    candidates: scoredCandidates,
    events,
  });
  throw new RouteError(lastError ? lastError.message : "No eligible provider route is available", explain);
}

function blockedEvents(candidates: readonly ReturnType<typeof scorePolicyCandidates>[number][]): RouteExplainEvent[] {
  return candidates.flatMap((candidate) => candidate.reasons.map((reason): RouteExplainEvent => ({
    type: "blocked",
    providerId: candidate.providerId,
    ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
    code: reason.code,
    message: reason.message,
    ...(reason.metadata ? { metadata: reason.metadata } : {}),
  })));
}

function canFallbackForRequest(options: RouteChatOptions, exactModel: boolean) {
  if (!exactModel) {
    return true;
  }

  const requestedModel = options.requestedModel ?? options.request.model;
  return Boolean(options.equivalentModelAliases?.[requestedModel]?.length);
}

function validateResponse(providerId: AllowedProviderId, modelId: string, response: NormalizedChatResponse) {
  if (response.providerId !== providerId) {
    throw new NormalizedProviderError({
      providerId,
      code: "MALFORMED_RESPONSE",
      message: `${providerId} returned response for provider ${response.providerId}`,
      retryable: true,
    });
  }

  if (typeof response.message.content !== "string" || response.message.content.length === 0) {
    throw new NormalizedProviderError({
      providerId,
      code: "MALFORMED_RESPONSE",
      message: `${providerId}/${modelId} returned an empty assistant response`,
      retryable: true,
    });
  }

  return response;
}

function normalizeRouteError(providerId: AllowedProviderId, error: unknown) {
  return normalizeProviderError(providerId, error);
}

function readCooldown(error: NormalizedProviderError, now: Date): {
  readonly cooldownUntil?: Date;
  readonly source: RetryAfterSource;
} {
  const metadata = error.metadata;
  const cooldownUntil = metadata?.cooldownUntil;
  if (typeof cooldownUntil === "string") {
    const parsed = new Date(cooldownUntil);
    if (!Number.isNaN(parsed.getTime())) {
      return { cooldownUntil: parsed, source: "metadata" };
    }
  }

  const cooldownMs = metadata?.cooldownMs;
  if (typeof cooldownMs === "number" && Number.isFinite(cooldownMs) && cooldownMs >= 0) {
    return { cooldownUntil: new Date(now.getTime() + cooldownMs), source: "metadata" };
  }

  if (error.code === "RATE_LIMIT" || error.code === "QUOTA_EXCEEDED") {
    return { cooldownUntil: new Date(now.getTime() + 10 * 60 * 1000), source: "policy" };
  }

  return { source: "none" };
}

function mergeProviderState(
  explicitState: Partial<Record<AllowedProviderId, ProviderPolicyState>> | undefined,
  ledgerRows: readonly LedgerProviderStateSnapshot[] | undefined,
  now: Date,
) {
  const merged: Partial<Record<AllowedProviderId, ProviderPolicyState>> = { ...(explicitState ?? {}) };

  for (const row of ledgerRows ?? []) {
    const existing = merged[row.provider] ?? {};
    const cooldownUntil = row.cooldown_until ? new Date(row.cooldown_until) : undefined;
    merged[row.provider] = {
      ...existing,
      ...(row.state === "outage" ? { status: "unavailable" as const } : {}),
      ...(row.state === "quota_exceeded" ? { quotaExceeded: true } : {}),
      ...(cooldownUntil && cooldownUntil.getTime() > now.getTime() ? { cooldownUntil } : {}),
    };
  }

  return merged;
}

function ledgerStateForError(code: NormalizedProviderErrorCode, hasCooldown: boolean): ProviderStateInput["state"] {
  if (hasCooldown) {
    return code === "RATE_LIMIT" ? "rate_limited" : "cooldown";
  }

  if (code === "QUOTA_EXCEEDED") {
    return "quota_exceeded";
  }

  if (code === "MISSING_CREDENTIALS" || code === "AUTH_FAILED") {
    return "missing_credentials";
  }

  return "outage";
}

function elapsedMs(startedAt: number) {
  return Math.max(0, Date.now() - startedAt);
}
