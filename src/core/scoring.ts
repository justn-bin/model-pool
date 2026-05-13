import type { PolicyCandidate } from "./policy.js";
import type { RouteExplainCandidate } from "./explain.js";

export interface ScoredRouteCandidate extends RouteExplainCandidate {
  readonly sourceIndex: number;
}

export function scorePolicyCandidates(candidates: readonly PolicyCandidate[]): readonly ScoredRouteCandidate[] {
  return candidates
    .map((candidate, index): ScoredRouteCandidate => ({
      providerId: candidate.providerId,
      ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
      eligible: candidate.eligible,
      score: candidate.eligible ? 1_000 - index : -index,
      reasons: candidate.blockReasons,
      sourceIndex: index,
    }))
    .sort((left, right) => right.score - left.score || left.sourceIndex - right.sourceIndex);
}

export function eligibleScoredCandidates(candidates: readonly ScoredRouteCandidate[]) {
  return candidates.filter((candidate) => candidate.eligible);
}
