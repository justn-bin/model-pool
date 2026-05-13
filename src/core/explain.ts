import type { AllowedProviderId } from "../config/index.js";
import type { NormalizedProviderErrorCode } from "./types.js";
import type { PolicyBlockReason, PrivacyClass } from "./policy.js";

export type RouteExplainEventType = "blocked" | "attempt" | "fallback" | "selected" | "failed";

export interface RouteExplainProviderRef {
  readonly providerId: AllowedProviderId;
  readonly modelId?: string;
}

export interface RouteExplainEvent {
  readonly type: RouteExplainEventType;
  readonly providerId: AllowedProviderId;
  readonly modelId?: string;
  readonly code?: NormalizedProviderErrorCode | PolicyBlockReason["code"] | "RESPONSE_INVALID";
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RouteExplainCandidate {
  readonly providerId: AllowedProviderId;
  readonly modelId?: string;
  readonly eligible: boolean;
  readonly score: number;
  readonly reasons: readonly PolicyBlockReason[];
}

export interface RouteExplain {
  readonly profileName: string;
  readonly privacy: PrivacyClass;
  readonly exactModel: boolean;
  readonly selected?: RouteExplainProviderRef;
  readonly candidates: readonly RouteExplainCandidate[];
  readonly events: readonly RouteExplainEvent[];
}

export function createRouteExplain(options: {
  readonly profileName: string;
  readonly privacy: PrivacyClass;
  readonly exactModel: boolean;
  readonly selected?: RouteExplainProviderRef;
  readonly candidates: readonly RouteExplainCandidate[];
  readonly events: readonly RouteExplainEvent[];
}): RouteExplain {
  return {
    profileName: options.profileName,
    privacy: options.privacy,
    exactModel: options.exactModel,
    ...(options.selected ? { selected: options.selected } : {}),
    candidates: options.candidates,
    events: options.events,
  };
}
