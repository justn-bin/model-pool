import { selectPolicyCandidates } from "../../src/core/index.js";
import type { ModelPoolConfig } from "../../src/config/index.js";
import type { PolicyCandidate, ProviderPolicyState, PrivacyClass } from "../../src/core/index.js";

const allProvidersConfig: ModelPoolConfig = {
  ledgerPath: ".modelpool/test.sqlite",
  server: { port: 4545 },
  providers: {
    opencode: {
      enabled: true,
      apiKey: "opencode-token",
      models: ["opencode-chat"],
    },
    groq: {
      enabled: true,
      apiKey: "groq-token",
      models: ["llama-3.3-70b-versatile"],
    },
    ollama: {
      enabled: true,
      baseUrl: "http://127.0.0.1:11434",
      models: ["llama3.2"],
    },
  },
  profiles: {
    default: {
      providers: ["opencode", "groq", "ollama"],
      fallbackModels: [],
    },
    fast: {
      providers: ["opencode", "groq", "ollama"],
      fallbackModels: [],
    },
    local: {
      providers: ["ollama"],
      model: "llama3.2",
      fallbackModels: [],
    },
  },
  routing: {
    defaultProfile: "default",
    maxAttempts: 3,
  },
  privacy: {
    sensitivity: "public",
    allowLogging: false,
  },
  modelRegistry: [
    {
      id: "opencode-chat",
      provider: "opencode",
      capabilities: ["chat", "streaming"],
      experimental: false,
    },
    {
      id: "llama-3.3-70b-versatile",
      provider: "groq",
      capabilities: ["chat"],
      experimental: false,
    },
    {
      id: "llama3.2",
      provider: "ollama",
      capabilities: ["chat", "json-mode"],
      experimental: false,
    },
  ],
};

const readyProviderState: Record<"opencode" | "groq" | "ollama", ProviderPolicyState> = {
  opencode: { status: "ready" },
  groq: { status: "ready" },
  ollama: { status: "ready" },
};

const eligibleProviderIds = (candidates: readonly PolicyCandidate[]) => candidates.map((candidate) => candidate.providerId);
const blockCodesFor = (candidate: PolicyCandidate) => candidate.blockReasons.map((reason) => reason.code);
const byProvider = (candidates: readonly PolicyCandidate[], providerId: PolicyCandidate["providerId"]) => {
  const candidate = candidates.find((entry) => entry.providerId === providerId);
  if (!candidate) {
    throw new Error(`missing candidate ${providerId}`);
  }

  return candidate;
};

function configWithPrivacy(privacy: PrivacyClass): ModelPoolConfig {
  return {
    ...allProvidersConfig,
    privacy: {
      sensitivity: privacy,
      allowLogging: false,
    },
  };
}

describe("policy engine", () => {
  it("routes public traffic free-first through eligible OpenCode, Groq, then Ollama", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      providerState: readyProviderState,
    });

    expect(selection.privacy).toBe("public");
    expect(selection.profileBehavior).toBe("free-first");
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["opencode", "groq", "ollama"]);
    expect(selection.blockedCandidates).toEqual([]);
  });

  it("routes fast profile through Groq, OpenCode, then Ollama when all are eligible", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      profileName: "fast",
      profileBehavior: "fast",
      providerState: readyProviderState,
    });

    expect(selection.profileBehavior).toBe("fast");
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["groq", "opencode", "ollama"]);
  });

  it("keeps private routing local-first and blocks remotes unless explicitly allowed", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("private"),
      providerState: readyProviderState,
    });

    expect(selection.profileBehavior).toBe("private");
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PRIVACY_BLOCKED");
    expect(blockCodesFor(byProvider(selection.candidates, "groq"))).toContain("PRIVACY_BLOCKED");
  });

  it("allows explicitly approved private remotes after local Ollama", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("private"),
      providerState: readyProviderState,
      allowRemoteProvidersForPrivate: ["groq"],
    });

    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["ollama", "groq"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PRIVACY_BLOCKED");
  });

  it("blocks external providers for sensitive routing by default", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("sensitive"),
      providerState: readyProviderState,
      allowRemoteProvidersForPrivate: ["opencode", "groq"],
    });

    expect(selection.profileBehavior).toBe("sensitive");
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PRIVACY_BLOCKED");
    expect(blockCodesFor(byProvider(selection.candidates, "groq"))).toContain("PRIVACY_BLOCKED");
  });

  it("blocks secret external providers and selects Ollama only when local is eligible", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("secret"),
      providerState: readyProviderState,
      allowRemoteProvidersForPrivate: ["opencode", "groq"],
    });

    expect(selection.profileBehavior).toBe("secret");
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PRIVACY_BLOCKED");
    expect(blockCodesFor(byProvider(selection.candidates, "groq"))).toContain("PRIVACY_BLOCKED");
  });

  it("fails secret routing clearly when local Ollama is unavailable", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("secret"),
      providerState: {
        ...readyProviderState,
        ollama: { status: "unavailable" },
      },
    });

    expect(selection.eligibleCandidates).toEqual([]);
    expect(blockCodesFor(byProvider(selection.candidates, "ollama"))).toContain("PROVIDER_UNAVAILABLE");
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PRIVACY_BLOCKED");
  });

  it("enforces exact-model constraints without falling back to another provider model", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      providerState: readyProviderState,
      exactModel: true,
      requestedModel: "llama-3.3-70b-versatile",
    });

    expect(selection.exactModel).toBe(true);
    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["groq"]);
    expect(byProvider(selection.candidates, "groq").modelId).toBe("llama-3.3-70b-versatile");
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("EXACT_MODEL_UNAVAILABLE");
    expect(blockCodesFor(byProvider(selection.candidates, "ollama"))).toContain("EXACT_MODEL_UNAVAILABLE");
  });

  it("blocks providers on cooldown while preserving other eligible providers", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      now: new Date("2026-05-12T00:00:00.000Z"),
      providerState: {
        ...readyProviderState,
        opencode: { status: "ready", cooldownUntil: new Date("2026-05-12T00:01:00.000Z") },
      },
    });

    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["groq", "ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("PROVIDER_ON_COOLDOWN");
  });

  it("blocks missing remote credentials", () => {
    const config: ModelPoolConfig = {
      ...allProvidersConfig,
      providers: {
        ...allProvidersConfig.providers,
        opencode: {
          enabled: true,
          models: ["opencode-chat"],
        },
      },
    };

    const selection = selectPolicyCandidates({
      config,
      providerState: {
        ...readyProviderState,
        opencode: { status: "ready", hasCredentials: false },
      },
    });

    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["groq", "ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "opencode"))).toContain("MISSING_CREDENTIALS");
  });

  it("blocks quota-exceeded providers without bypassing to unavailable accounts", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      providerState: {
        ...readyProviderState,
        groq: { status: "ready", quotaExceeded: true },
      },
    });

    expect(eligibleProviderIds(selection.eligibleCandidates)).toEqual(["opencode", "ollama"]);
    expect(blockCodesFor(byProvider(selection.candidates, "groq"))).toContain("QUOTA_EXCEEDED");
  });

  it("reports capability and non-fallback policy metadata without executing providers", () => {
    const selection = selectPolicyCandidates({
      config: configWithPrivacy("public"),
      providerState: readyProviderState,
      requiredCapabilities: ["tool-calls"],
    });

    expect(selection.eligibleCandidates).toEqual([]);
    expect(selection.nonFallbackErrorCodes).toEqual([
      "MISSING_CREDENTIALS",
      "AUTH_FAILED",
      "MODEL_UNAVAILABLE",
      "POLICY_ERROR",
      "CONFIG_ERROR",
    ]);
    expect(selection.candidates.every((candidate) => blockCodesFor(candidate).includes("CAPABILITY_UNAVAILABLE"))).toBe(true);
  });
});
