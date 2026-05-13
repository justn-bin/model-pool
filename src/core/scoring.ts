import type { AllowedProviderId } from "../config/index.js";
import type { RouteExplainCandidate } from "./explain.js";
import type { PolicyBlockReason, PolicyCandidate, PrivacyClass } from "./policy.js";
import type { ModelPoolRouteGroup } from "./routeGroups.js";
import type { NormalizedProviderErrorCode } from "./types.js";

export interface ScoredRouteCandidate extends RouteExplainCandidate {
  readonly sourceIndex: number;
}

export interface RouteHealthSnapshot {
  readonly provider: AllowedProviderId;
  readonly model: string;
  readonly success_count: number;
  readonly failure_count: number;
  readonly p50_latency_ms: number | null;
  readonly last_success_at: string | null;
  readonly last_failure_at: string | null;
  readonly cooldown_until: string | null;
  readonly error_code: NormalizedProviderErrorCode | null;
  readonly updated_at: string;
}

export interface ScorePolicyCandidatesOptions {
  readonly routeGroup?: ModelPoolRouteGroup;
  readonly routeHealth?: readonly RouteHealthSnapshot[];
  readonly privacy?: PrivacyClass;
  readonly now?: Date;
}

const providerOrder: readonly AllowedProviderId[] = ["opencode", "groq", "ollama"];
const fastFallbackOrder: readonly AllowedProviderId[] = ["groq", "opencode", "ollama"];
const latencyFreshnessMs = 10 * 60 * 1000;

export function scorePolicyCandidates(
  candidates: readonly PolicyCandidate[],
  options: ScorePolicyCandidatesOptions = {},
): readonly ScoredRouteCandidate[] {
  const now = options.now ?? new Date();
  const routeGroup = options.routeGroup ?? "free";
  const healthByCandidate = new Map<string, RouteHealthSnapshot>();
  for (const row of options.routeHealth ?? []) {
    healthByCandidate.set(candidateKey(row.provider, row.model), row);
  }

  return candidates
    .map((candidate, index): ScoredRouteCandidate => {
      const health = candidate.modelId ? healthByCandidate.get(candidateKey(candidate.providerId, candidate.modelId)) : undefined;
      const cooldownReason = cooldownBlockReason(candidate, health, now);
      const reasons = cooldownReason ? [...candidate.blockReasons, cooldownReason] : candidate.blockReasons;
      const eligible = candidate.eligible && !cooldownReason;
      return {
        providerId: candidate.providerId,
        ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
        eligible,
        score: scoreCandidate({ candidate, index, routeGroup, health, privacy: options.privacy, eligible, now }),
        reasons,
        sourceIndex: index,
      };
    })
    .sort((left, right) => compareCandidates(left, right, routeGroup, healthByCandidate, now));
}

export function eligibleScoredCandidates(candidates: readonly ScoredRouteCandidate[]) {
  return candidates.filter((candidate) => candidate.eligible);
}

function scoreCandidate(options: {
  readonly candidate: PolicyCandidate;
  readonly index: number;
  readonly routeGroup: ModelPoolRouteGroup;
  readonly health: RouteHealthSnapshot | undefined;
  readonly privacy: PrivacyClass | undefined;
  readonly eligible: boolean;
  readonly now: Date;
}) {
  if (!options.eligible) {
    return -options.index;
  }

  if (options.routeGroup === "balanced") {
    return balancedScore(options.candidate.providerId, options.health, options.privacy, options.now);
  }

  if (options.routeGroup === "capable") {
    return 10_000 - capableRank(options.candidate) * 100 - providerRank(options.candidate.providerId);
  }

  if (options.routeGroup === "fast") {
    const freshLatency = freshP50Latency(options.health, options.now);
    if (freshLatency !== undefined) {
      return 10_000 - freshLatency;
    }

    return 1_000 - fastProviderRank(options.candidate.providerId) * 10 - options.index;
  }

  return 1_000 - options.index;
}

function compareCandidates(
  left: ScoredRouteCandidate,
  right: ScoredRouteCandidate,
  routeGroup: ModelPoolRouteGroup,
  healthByCandidate: ReadonlyMap<string, RouteHealthSnapshot>,
  now: Date,
) {
  if (routeGroup === "fast") {
    const leftLatency = latencyForScored(left, healthByCandidate, now);
    const rightLatency = latencyForScored(right, healthByCandidate, now);
    if (leftLatency !== undefined && rightLatency !== undefined && leftLatency !== rightLatency) {
      return leftLatency - rightLatency;
    }
    if (leftLatency !== undefined && rightLatency === undefined) {
      return -1;
    }
    if (leftLatency === undefined && rightLatency !== undefined) {
      return 1;
    }

    const successDelta = successRateForScored(right, healthByCandidate) - successRateForScored(left, healthByCandidate);
    if (successDelta !== 0) {
      return successDelta;
    }

    return fastProviderRank(left.providerId) - fastProviderRank(right.providerId) || left.sourceIndex - right.sourceIndex;
  }

  if (routeGroup === "balanced") {
    if (right.score !== left.score) {
      return right.score - left.score;
    }

    const leftLatency = latencyForScored(left, healthByCandidate, now) ?? Number.POSITIVE_INFINITY;
    const rightLatency = latencyForScored(right, healthByCandidate, now) ?? Number.POSITIVE_INFINITY;
    return leftLatency - rightLatency || providerRank(left.providerId) - providerRank(right.providerId) || left.sourceIndex - right.sourceIndex;
  }

  return right.score - left.score || left.sourceIndex - right.sourceIndex;
}

function balancedScore(providerId: AllowedProviderId, health: RouteHealthSnapshot | undefined, privacy: PrivacyClass | undefined, now: Date) {
  const providerPriority = privacy && privacy !== "public"
    ? providerId === "ollama" ? 40 : 0
    : providerId === "opencode" ? 30 : providerId === "groq" ? 25 : 20;
  const successRatePoints = Math.floor(successRate(health));
  const latency = freshP50Latency(health, now);
  const latencyPenalty = latency === undefined ? 20 : Math.floor(Math.min(latency, 10_000) / 100);
  return providerPriority + successRatePoints - latencyPenalty;
}

function successRate(health: RouteHealthSnapshot | undefined) {
  if (!health) {
    return 50;
  }

  const total = health.success_count + health.failure_count;
  if (total === 0) {
    return 50;
  }

  return (health.success_count / total) * 100;
}

function freshP50Latency(health: RouteHealthSnapshot | undefined, now: Date) {
  if (!health || health.p50_latency_ms === null || !health.last_success_at) {
    return undefined;
  }

  const lastSuccessAt = new Date(health.last_success_at).getTime();
  if (Number.isNaN(lastSuccessAt) || now.getTime() - lastSuccessAt > latencyFreshnessMs) {
    return undefined;
  }

  return health.p50_latency_ms;
}

function cooldownBlockReason(candidate: PolicyCandidate, health: RouteHealthSnapshot | undefined, now: Date): PolicyBlockReason | undefined {
  if (!health?.cooldown_until) {
    return undefined;
  }

  const cooldownUntil = new Date(health.cooldown_until);
  if (Number.isNaN(cooldownUntil.getTime()) || cooldownUntil.getTime() <= now.getTime()) {
    return undefined;
  }

  return {
    code: "PROVIDER_ON_COOLDOWN",
    message: `${candidate.providerId}${candidate.modelId ? `/${candidate.modelId}` : ""} is cooling down`,
    metadata: {
      cooldownUntil: cooldownUntil.toISOString(),
      ...(health.error_code ? { errorCode: health.error_code } : {}),
    },
  };
}

function capableRank(candidate: PolicyCandidate) {
  if (candidate.providerId === "opencode") {
    return 0;
  }

  if (candidate.providerId === "groq" && candidate.modelId === "llama-3.3-70b-versatile") {
    return 1;
  }

  if (candidate.providerId === "ollama") {
    return 2;
  }

  return 3 + providerRank(candidate.providerId);
}

function providerRank(providerId: AllowedProviderId) {
  const index = providerOrder.indexOf(providerId);
  return index === -1 ? providerOrder.length : index;
}

function fastProviderRank(providerId: AllowedProviderId) {
  const index = fastFallbackOrder.indexOf(providerId);
  return index === -1 ? fastFallbackOrder.length : index;
}

function latencyForScored(candidate: ScoredRouteCandidate, healthByCandidate: ReadonlyMap<string, RouteHealthSnapshot>, now: Date) {
  return candidate.modelId ? freshP50Latency(healthByCandidate.get(candidateKey(candidate.providerId, candidate.modelId)), now) : undefined;
}

function successRateForScored(candidate: ScoredRouteCandidate, healthByCandidate: ReadonlyMap<string, RouteHealthSnapshot>) {
  return candidate.modelId ? successRate(healthByCandidate.get(candidateKey(candidate.providerId, candidate.modelId))) : 50;
}

function candidateKey(provider: AllowedProviderId, model: string) {
  return `${provider}\u0000${model}`;
}
