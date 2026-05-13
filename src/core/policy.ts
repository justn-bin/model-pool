import type { AllowedProviderId, ModelPoolConfig, ModelRegistryEntry } from "../config/index.js";
import type { NormalizedProviderErrorCode, ProviderCapability, ProviderStatus } from "./types.js";

export type PrivacyClass = "public" | "private" | "sensitive" | "secret";

export type RouteProfile = "free-first" | "fast" | "balanced" | "capable" | string;

export type PolicyBlockReasonCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_DISABLED"
  | "PROVIDER_NOT_IN_PROFILE"
  | "MISSING_CREDENTIALS"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_ON_COOLDOWN"
  | "QUOTA_EXCEEDED"
  | "PRIVACY_BLOCKED"
  | "EXACT_MODEL_UNAVAILABLE"
  | "CAPABILITY_UNAVAILABLE";

export interface ProviderPolicyState {
  readonly status?: ProviderStatus;
  readonly hasCredentials?: boolean;
  readonly cooldownUntil?: Date;
  readonly quotaExceeded?: boolean;
}

export interface PolicyBlockReason {
  readonly code: PolicyBlockReasonCode;
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PolicyCandidate {
  readonly providerId: AllowedProviderId;
  readonly modelId?: string;
  readonly eligible: boolean;
  readonly blockReasons: readonly PolicyBlockReason[];
}

export interface PolicySelection {
  readonly privacy: PrivacyClass;
  readonly profileName: string;
  readonly profileBehavior: "free-first" | "fast" | "balanced" | "capable" | "private" | "sensitive" | "secret";
  readonly exactModel: boolean;
  readonly candidates: readonly PolicyCandidate[];
  readonly eligibleCandidates: readonly PolicyCandidate[];
  readonly blockedCandidates: readonly PolicyCandidate[];
  readonly nonFallbackErrorCodes: readonly NormalizedProviderErrorCode[];
}

export interface SelectPolicyCandidatesOptions {
  readonly config: ModelPoolConfig;
  readonly profileName?: string;
  readonly privacy?: PrivacyClass;
  readonly profileBehavior?: RouteProfile;
  readonly exactModel?: boolean;
  readonly requestedModel?: string;
  readonly equivalentModelAliases?: Readonly<Record<string, readonly string[]>>;
  readonly requiredCapabilities?: readonly ProviderCapability[];
  readonly providerState?: Partial<Record<AllowedProviderId, ProviderPolicyState>>;
  readonly allowRemoteProvidersForPrivate?: readonly AllowedProviderId[];
  readonly now?: Date;
}

const publicOrder: readonly AllowedProviderId[] = ["opencode", "groq", "ollama"];
const fastOrder: readonly AllowedProviderId[] = ["groq", "opencode", "ollama"];
const privateOrder: readonly AllowedProviderId[] = ["ollama", "opencode", "groq"];
const remoteProviderIds = new Set<AllowedProviderId>(["opencode", "groq"]);

const nonFallbackErrorCodes: readonly NormalizedProviderErrorCode[] = [
  "MISSING_CREDENTIALS",
  "AUTH_FAILED",
  "MODEL_UNAVAILABLE",
  "POLICY_ERROR",
  "CONFIG_ERROR",
];

export function classifyPrivacy(value: PrivacyClass | undefined, fallback: PrivacyClass = "private"): PrivacyClass {
  return value ?? fallback;
}

export function selectPolicyCandidates(options: SelectPolicyCandidatesOptions): PolicySelection {
  const profileName = options.profileName ?? options.config.routing.defaultProfile;
  const profile = options.config.profiles[profileName];
  const privacy = classifyPrivacy(options.privacy, options.config.privacy.sensitivity);
  const behavior = resolveBehavior(options.profileBehavior, privacy);
  const orderedProviders = orderProviders(behavior);
  const profileProviders = new Set<AllowedProviderId>(profile?.providers ?? []);
  const allowedPrivateRemotes = new Set(options.allowRemoteProvidersForPrivate ?? []);
  const now = options.now ?? new Date();

  const candidates = orderedProviders.map((providerId) => {
    const blockReasons: PolicyBlockReason[] = [];
    const providerConfig = options.config.providers[providerId];
    const runtimeState = options.providerState?.[providerId];

    if (!providerConfig) {
      blockReasons.push(reason("PROVIDER_NOT_CONFIGURED", `${providerId} is not configured`));
    } else if (!providerConfig.enabled) {
      blockReasons.push(reason("PROVIDER_DISABLED", `${providerId} is disabled`));
    }

    if (!profile || !profileProviders.has(providerId)) {
      blockReasons.push(reason("PROVIDER_NOT_IN_PROFILE", `${providerId} is not allowed by profile ${profileName}`));
    }

    const privacyReason = privacyBlockReason(providerId, privacy, allowedPrivateRemotes);
    if (privacyReason) {
      blockReasons.push(privacyReason);
    }

    if (remoteProviderIds.has(providerId) && !hasRemoteCredentials(providerConfig?.apiKey, runtimeState?.hasCredentials)) {
      blockReasons.push(reason("MISSING_CREDENTIALS", `${providerId} is missing credentials`));
    }

    if (runtimeState?.status === "unavailable") {
      blockReasons.push(reason("PROVIDER_UNAVAILABLE", `${providerId} is unavailable`));
    }

    if (runtimeState?.cooldownUntil && runtimeState.cooldownUntil.getTime() > now.getTime()) {
      blockReasons.push(reason("PROVIDER_ON_COOLDOWN", `${providerId} is cooling down`, {
        cooldownUntil: runtimeState.cooldownUntil.toISOString(),
      }));
    }

    if (runtimeState?.quotaExceeded) {
      blockReasons.push(reason("QUOTA_EXCEEDED", `${providerId} quota is exhausted`));
    }

    const modelId = resolveModelId({
      config: options.config,
      providerId,
      profileModel: profile?.model,
      requestedModel: options.requestedModel,
      ...(options.equivalentModelAliases ? { equivalentModelAliases: options.equivalentModelAliases } : {}),
      exactModel: options.exactModel ?? false,
    });

    if (!modelId && options.exactModel) {
      blockReasons.push(reason("EXACT_MODEL_UNAVAILABLE", `${providerId} does not expose exact model ${options.requestedModel ?? profile?.model ?? "<unspecified>"}`));
    }

    if (modelId && options.requiredCapabilities?.length) {
      const model = findModel(options.config.modelRegistry, providerId, modelId);
      const modelCapabilities = model?.capabilities as readonly ProviderCapability[] | undefined;
      const missingCapabilities = options.requiredCapabilities.filter((capability) => !modelCapabilities?.includes(capability));
      if (missingCapabilities.length > 0) {
        blockReasons.push(reason("CAPABILITY_UNAVAILABLE", `${providerId}/${modelId} lacks required capabilities`, {
          missingCapabilities,
        }));
      }
    }

    return {
      providerId,
      ...(modelId ? { modelId } : {}),
      eligible: blockReasons.length === 0,
      blockReasons,
    } satisfies PolicyCandidate;
  });

  return {
    privacy,
    profileName,
    profileBehavior: behavior,
    exactModel: options.exactModel ?? false,
    candidates,
    eligibleCandidates: candidates.filter((candidate) => candidate.eligible),
    blockedCandidates: candidates.filter((candidate) => !candidate.eligible),
    nonFallbackErrorCodes,
  };
}

function resolveBehavior(profileBehavior: RouteProfile | undefined, privacy: PrivacyClass): PolicySelection["profileBehavior"] {
  if (profileBehavior === "fast" || profileBehavior === "balanced" || profileBehavior === "capable") {
    return profileBehavior;
  }

  if (privacy === "public") {
    return "free-first";
  }

  return privacy;
}

function orderProviders(behavior: PolicySelection["profileBehavior"]): readonly AllowedProviderId[] {
  if (behavior === "fast") {
    return fastOrder;
  }

  if (behavior === "free-first" || behavior === "balanced" || behavior === "capable") {
    return publicOrder;
  }

  return privateOrder;
}

function privacyBlockReason(
  providerId: AllowedProviderId,
  privacy: PrivacyClass,
  allowedPrivateRemotes: ReadonlySet<AllowedProviderId>,
): PolicyBlockReason | undefined {
  if (!remoteProviderIds.has(providerId)) {
    return undefined;
  }

  if (privacy === "private" && !allowedPrivateRemotes.has(providerId)) {
    return reason("PRIVACY_BLOCKED", `${providerId} is remote and private routing did not explicitly allow it`, { privacy });
  }

  if (privacy === "sensitive") {
    return reason("PRIVACY_BLOCKED", `${providerId} is external and sensitive routing is local-only by default`, { privacy });
  }

  if (privacy === "secret") {
    return reason("PRIVACY_BLOCKED", `${providerId} is external and secret routing blocks external providers`, { privacy });
  }

  return undefined;
}

function hasRemoteCredentials(configApiKey: string | undefined, runtimeHasCredentials: boolean | undefined): boolean {
  return runtimeHasCredentials ?? Boolean(configApiKey);
}

function resolveModelId(options: {
  readonly config: ModelPoolConfig;
  readonly providerId: AllowedProviderId;
  readonly profileModel: string | undefined;
  readonly requestedModel: string | undefined;
  readonly equivalentModelAliases?: Readonly<Record<string, readonly string[]>>;
  readonly exactModel: boolean;
}): string | undefined {
  const targetModel = options.requestedModel ?? options.profileModel;

  if (options.exactModel) {
    if (!targetModel) {
      return undefined;
    }

    const equivalentModels = [targetModel, ...(options.equivalentModelAliases?.[targetModel] ?? [])];
    return equivalentModels.find((modelId) => providerHasModel(options.config, options.providerId, modelId));
  }

  if (targetModel && providerHasModel(options.config, options.providerId, targetModel)) {
    return targetModel;
  }

  const providerConfigModel = options.config.providers[options.providerId]?.models[0];
  if (providerConfigModel) {
    return providerConfigModel;
  }

  return options.config.modelRegistry.find((model) => model.provider === options.providerId)?.id;
}

function providerHasModel(config: ModelPoolConfig, providerId: AllowedProviderId, modelId: string): boolean {
  return Boolean(config.providers[providerId]?.models.includes(modelId) || findModel(config.modelRegistry, providerId, modelId));
}

function findModel(
  registry: readonly ModelRegistryEntry[],
  providerId: AllowedProviderId,
  modelId: string,
): ModelRegistryEntry | undefined {
  return registry.find((model) => model.provider === providerId && model.id === modelId);
}

function reason(
  code: PolicyBlockReasonCode,
  message: string,
  metadata?: Readonly<Record<string, unknown>>,
): PolicyBlockReason {
  return {
    code,
    message,
    ...(metadata ? { metadata } : {}),
  };
}
