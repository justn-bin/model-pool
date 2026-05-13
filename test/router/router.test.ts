import { routeChat, RouteError } from "../../src/core/index.js";
import type {
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderAdapter,
  ProviderState,
  RouterLedger,
} from "../../src/core/index.js";
import type { RouteHealthSnapshot } from "../../src/core/scoring.js";
import type { ModelPoolConfig } from "../../src/config/index.js";
import type { ProviderStateInput, RequestLogInput } from "../../src/ledger/index.js";
import { createProviderError } from "../../src/providers/base.js";

const baseConfig: ModelPoolConfig = {
  ledgerPath: ".modelpool/test.sqlite",
  server: { port: 4545 },
  providers: {
    opencode: { enabled: true, apiKey: "opencode-token", models: ["opencode-chat"] },
    groq: { enabled: true, apiKey: "groq-token", models: ["llama-3.3-70b-versatile"] },
    ollama: { enabled: true, baseUrl: "http://127.0.0.1:11434", models: ["llama3.2"] },
  },
  profiles: {
    default: { providers: ["opencode", "groq", "ollama"], fallbackModels: [] },
    fast: { providers: ["opencode", "groq", "ollama"], fallbackModels: [] },
    local: { providers: ["ollama"], model: "llama3.2", fallbackModels: [] },
  },
  routing: { defaultProfile: "default", maxAttempts: 3 },
  privacy: { sensitivity: "public", allowLogging: false },
  modelRegistry: [
    { id: "opencode-chat", provider: "opencode", capabilities: ["chat", "streaming"], experimental: false },
    { id: "llama-3.3-70b-versatile", provider: "groq", capabilities: ["chat", "tool-calls"], experimental: false },
    { id: "llama3.2", provider: "ollama", capabilities: ["chat", "json-mode"], experimental: false },
  ],
};

const request: NormalizedChatRequest = {
  model: "opencode-chat",
  messages: [{ role: "user", content: "Hello" }],
};

describe("router", () => {
  it("falls back from public OpenCode quota exceeded to Groq success", async () => {
    const ledger = new MemoryLedger();
    const opencode = new ScriptedProvider("opencode", [createProviderError({
      providerId: "opencode",
      code: "QUOTA_EXCEEDED",
      message: "OpenCode quota was exceeded",
      retryable: false,
    })]);
    const groq = new ScriptedProvider("groq", [responseFor("groq", "llama-3.3-70b-versatile", "groq ok")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode, groq, ollama: new ScriptedProvider("ollama") },
      request,
      ledger,
      privacy: "public",
    });

    expect(result.response.providerId).toBe("groq");
    expect(result.explain.selected).toEqual({ providerId: "groq", modelId: "llama-3.3-70b-versatile" });
    expect(result.explain.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "fallback", providerId: "opencode", code: "QUOTA_EXCEEDED" }),
      expect.objectContaining({ type: "selected", providerId: "groq" }),
    ]));
    expect(opencode.calls).toHaveLength(1);
    expect(groq.calls).toHaveLength(1);
    expect(ledger.requests).toMatchObject([
      { provider: "opencode", success: false, errorCode: "QUOTA_EXCEEDED", fallbackTarget: "groq" },
      { provider: "groq", success: true },
    ]);
    expect(ledger.states[0]).toMatchObject({ provider: "opencode", state: "cooldown" });
  });

  it("fails private route clearly when Ollama is unavailable and remotes are unsafe", async () => {
    await expect(routeChat({
      config: { ...baseConfig, privacy: { sensitivity: "private", allowLogging: false } },
      providers: {
        opencode: new ScriptedProvider("opencode"),
        groq: new ScriptedProvider("groq"),
        ollama: new ScriptedProvider("ollama"),
      },
      request,
      providerState: { ollama: { status: "unavailable" } },
    })).rejects.toMatchObject({ name: "RouteError" });

    try {
      await routeChat({
        config: { ...baseConfig, privacy: { sensitivity: "private", allowLogging: false } },
        providers: {
          opencode: new ScriptedProvider("opencode"),
          groq: new ScriptedProvider("groq"),
          ollama: new ScriptedProvider("ollama"),
        },
        request,
        providerState: { ollama: { status: "unavailable" } },
      });
    } catch (error) {
      expect(error).toBeInstanceOf(RouteError);
      const routeError = error as RouteError;
      expect(routeError.explain.selected).toBeUndefined();
      expect(routeError.explain.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ providerId: "ollama", code: "PROVIDER_UNAVAILABLE" }),
        expect.objectContaining({ providerId: "opencode", code: "PRIVACY_BLOCKED" }),
        expect.objectContaining({ providerId: "groq", code: "PRIVACY_BLOCKED" }),
      ]));
    }
  });

  it("routes fast profile to Groq first", async () => {
    const groq = new ScriptedProvider("groq", [responseFor("groq", "llama-3.3-70b-versatile", "fast")]);
    const result = await routeChat({
      config: baseConfig,
      providers: { opencode: new ScriptedProvider("opencode"), groq, ollama: new ScriptedProvider("ollama") },
      request,
      profileName: "fast",
      profileBehavior: "fast",
      privacy: "public",
    });

    expect(result.response.providerId).toBe("groq");
    expect(groq.calls[0]?.model).toBe("llama-3.3-70b-versatile");
    expect(result.explain.candidates.filter((candidate) => candidate.eligible).map((candidate) => candidate.providerId)).toEqual([
      "groq",
      "opencode",
      "ollama",
    ]);
  });

  it("routes modelpool/fast to the lowest fresh passive p50 latency", async () => {
    const ledger = new MemoryLedger([
      health("opencode", "opencode-chat", { p50LatencyMs: 120, lastSuccessAt: "2026-05-13T00:00:00.000Z" }),
      health("groq", "llama-3.3-70b-versatile", { p50LatencyMs: 300, lastSuccessAt: "2026-05-13T00:00:00.000Z" }),
      health("ollama", "llama3.2", { p50LatencyMs: 40, lastSuccessAt: "2026-05-13T00:00:00.000Z" }),
    ]);
    const ollama = new ScriptedProvider("ollama", [responseFor("ollama", "llama3.2", "fast local")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode: new ScriptedProvider("opencode"), groq: new ScriptedProvider("groq"), ollama },
      request: { ...request, model: "modelpool/fast" },
      ledger,
      routeGroup: "fast",
      exactModel: false,
      privacy: "public",
      now: new Date("2026-05-13T00:05:00.000Z"),
    });

    expect(result.response.providerId).toBe("ollama");
    expect(ollama.calls[0]?.model).toBe("llama3.2");
  });

  it("routes modelpool/balanced by weighted success and latency score", async () => {
    const ledger = new MemoryLedger([
      health("opencode", "opencode-chat", { successCount: 1, failureCount: 19, p50LatencyMs: 9000, lastSuccessAt: "2026-05-13T00:00:00.000Z" }),
      health("groq", "llama-3.3-70b-versatile", { successCount: 20, failureCount: 0, p50LatencyMs: 100, lastSuccessAt: "2026-05-13T00:00:00.000Z" }),
    ]);
    const groq = new ScriptedProvider("groq", [responseFor("groq", "llama-3.3-70b-versatile", "balanced")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode: new ScriptedProvider("opencode"), groq, ollama: new ScriptedProvider("ollama") },
      request: { ...request, model: "modelpool/balanced" },
      ledger,
      routeGroup: "balanced",
      exactModel: false,
      privacy: "public",
      now: new Date("2026-05-13T00:05:00.000Z"),
    });

    expect(result.response.providerId).toBe("groq");
  });

  it("routes modelpool/capable by curated rank with cooldown fallback", async () => {
    const ledger = new MemoryLedger([
      health("opencode", "opencode-chat", { cooldownUntil: "2026-05-13T00:10:00.000Z", errorCode: "RATE_LIMIT" }),
    ]);
    const groq = new ScriptedProvider("groq", [responseFor("groq", "llama-3.3-70b-versatile", "capable")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode: new ScriptedProvider("opencode"), groq, ollama: new ScriptedProvider("ollama") },
      request: { ...request, model: "modelpool/capable" },
      ledger,
      routeGroup: "capable",
      exactModel: false,
      privacy: "public",
      now: new Date("2026-05-13T00:00:00.000Z"),
    });

    expect(result.response.providerId).toBe("groq");
    expect(result.explain.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "opencode", code: "PROVIDER_ON_COOLDOWN" }),
    ]));
  });

  it("normalizes 429/402 and quota-like messages into default cooldown failures", async () => {
    const ledger = new MemoryLedger();
    const statusError = new StatusError("Payment required", 402);
    const groq = new ScriptedProvider("groq", [statusError]);
    const opencode = new ScriptedProvider("opencode", [new Error("too many requests")]);
    const ollama = new ScriptedProvider("ollama", [responseFor("ollama", "llama3.2", "fallback")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode, groq, ollama },
      request,
      ledger,
      profileName: "fast",
      profileBehavior: "fast",
      privacy: "public",
      now: new Date("2026-05-13T00:00:00.000Z"),
    });

    expect(result.response.providerId).toBe("ollama");
    expect(ledger.requests[0]).toMatchObject({
      provider: "groq",
      success: false,
      errorCode: "QUOTA_EXCEEDED",
      cooldownUntil: new Date("2026-05-13T00:10:00.000Z"),
      retryAfterSource: "policy",
    });
  });

  it("does not record fallback target outside maxAttempts", async () => {
    const ledger = new MemoryLedger();
    const limitedConfig: ModelPoolConfig = {
      ...baseConfig,
      routing: { ...baseConfig.routing, maxAttempts: 1 },
    };
    const opencode = new ScriptedProvider("opencode", [createProviderError({
      providerId: "opencode",
      code: "RATE_LIMIT",
      message: "OpenCode rate limit was reached",
    })]);

    await expect(routeChat({
      config: limitedConfig,
      providers: { opencode, groq: new ScriptedProvider("groq"), ollama: new ScriptedProvider("ollama") },
      request,
      ledger,
      privacy: "public",
      now: new Date("2026-05-13T00:00:00.000Z"),
    })).rejects.toBeInstanceOf(RouteError);

    expect(ledger.requests[0]).toMatchObject({
      provider: "opencode",
      success: false,
      errorCode: "RATE_LIMIT",
      retryAfterSource: "policy",
    });
    expect(ledger.requests[0]?.fallbackTarget).toBeUndefined();
    expect(ledger.states[0]?.fallbackTarget).toBeUndefined();
  });

  it("does not fallback for exact model requests without explicit aliases", async () => {
    const groq = new ScriptedProvider("groq", [createProviderError({
      providerId: "groq",
      code: "RATE_LIMIT",
      message: "Groq rate limit was reached",
      metadata: { cooldownMs: 60_000, cooldownUntil: "2026-05-13T00:01:00.000Z" },
    })]);
    const ollama = new ScriptedProvider("ollama", [responseFor("ollama", "llama3.2", "local")]);

    await expect(routeChat({
      config: baseConfig,
      providers: { opencode: new ScriptedProvider("opencode"), groq, ollama },
      request: { ...request, model: "llama-3.3-70b-versatile" },
      privacy: "public",
      exactModel: true,
      requestedModel: "llama-3.3-70b-versatile",
      now: new Date("2026-05-13T00:00:00.000Z"),
    })).rejects.toBeInstanceOf(RouteError);
    expect(groq.calls).toHaveLength(1);
    expect(ollama.calls).toHaveLength(0);
  });

  it("skips providers on cooldown and selects the next eligible provider", async () => {
    const groq = new ScriptedProvider("groq", [responseFor("groq", "llama-3.3-70b-versatile", "cooldown skip")]);
    const opencode = new ScriptedProvider("opencode", [responseFor("opencode", "opencode-chat", "should not run")]);

    const result = await routeChat({
      config: baseConfig,
      providers: { opencode, groq, ollama: new ScriptedProvider("ollama") },
      request,
      privacy: "public",
      now: new Date("2026-05-13T00:00:00.000Z"),
      providerState: { opencode: { status: "ready", cooldownUntil: new Date("2026-05-13T00:05:00.000Z") } },
    });

    expect(result.response.providerId).toBe("groq");
    expect(opencode.calls).toHaveLength(0);
    expect(result.explain.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "opencode", code: "PROVIDER_ON_COOLDOWN" }),
    ]));
  });

  it("records Retry-After cooldown and does not retry the same provider before cooldown", async () => {
    const ledger = new MemoryLedger();
    const groq = new ScriptedProvider("groq", [createProviderError({
      providerId: "groq",
      code: "RATE_LIMIT",
      statusCode: 429,
      message: "Groq rate limit was reached",
      metadata: { cooldownMs: 120_000, cooldownUntil: "2026-05-13T00:02:00.000Z" },
    })]);
    const ollama = new ScriptedProvider("ollama", [responseFor("ollama", "llama3.2", "local ok")]);

    const first = await routeChat({
      config: baseConfig,
      providers: {
        opencode: new ScriptedProvider("opencode", [createProviderError({ providerId: "opencode", code: "QUOTA_EXCEEDED", message: "quota" })]),
        groq,
        ollama,
      },
      request,
      ledger,
      profileName: "fast",
      profileBehavior: "fast",
      privacy: "public",
      now: new Date("2026-05-13T00:00:00.000Z"),
    });

    expect(first.response.providerId).toBe("ollama");
    expect(groq.calls).toHaveLength(1);
    expect(ledger.requests[0]).toMatchObject({
      provider: "groq",
      success: false,
      errorCode: "RATE_LIMIT",
      cooldownUntil: new Date("2026-05-13T00:02:00.000Z"),
      retryAfterSource: "metadata",
      fallbackTarget: "opencode",
    });

    const second = await routeChat({
      config: baseConfig,
      providers: {
        opencode: new ScriptedProvider("opencode", [createProviderError({ providerId: "opencode", code: "QUOTA_EXCEEDED", message: "quota" })]),
        groq,
        ollama: new ScriptedProvider("ollama", [responseFor("ollama", "llama3.2", "second local")]),
      },
      request,
      ledger,
      profileName: "fast",
      profileBehavior: "fast",
      privacy: "public",
      now: new Date("2026-05-13T00:01:00.000Z"),
    });

    expect(second.response.providerId).toBe("ollama");
    expect(groq.calls).toHaveLength(1);
    expect(second.explain.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "groq", code: "PROVIDER_ON_COOLDOWN" }),
    ]));
  });
});

class ScriptedProvider implements ProviderAdapter {
  public readonly label: string;
  public readonly capabilities = ["chat"] as const;
  public readonly calls: NormalizedChatRequest[] = [];
  private readonly script: unknown[];

  public constructor(public readonly id: "opencode" | "groq" | "ollama", script: unknown[] = []) {
    this.label = id;
    this.script = script;
  }

  public async getState(): Promise<ProviderState> {
    return { status: "ready", checkedAt: new Date(0) };
  }

  public async listModels() {
    return [];
  }

  public async chat(request: NormalizedChatRequest): Promise<NormalizedChatResponse> {
    this.calls.push(request);
    const next = this.script.shift() ?? responseFor(this.id, request.model, `${this.id} ok`);
    if (next instanceof Error) {
      throw next;
    }

    return next as NormalizedChatResponse;
  }
}

class MemoryLedger implements RouterLedger {
  public readonly requests: RequestLogInput[] = [];
  public readonly states: ProviderStateInput[] = [];
  private readonly healthRows: RouteHealthSnapshot[];

  public constructor(healthRows: readonly RouteHealthSnapshot[] = []) {
    this.healthRows = [...healthRows];
  }

  public logRequest(input: RequestLogInput) {
    this.requests.push(input);
  }

  public recordProviderState(input: ProviderStateInput) {
    this.states.push(input);
  }

  public getProviderStates() {
    return this.states.map((state) => ({
      provider: state.provider,
      state: state.state,
      cooldown_until: state.cooldownUntil instanceof Date ? state.cooldownUntil.toISOString() : state.cooldownUntil ?? null,
      error_code: state.errorCode ?? null,
    }));
  }

  public getRouteHealth() {
    return this.healthRows;
  }
}

class StatusError extends Error {
  public constructor(message: string, public readonly statusCode: number) {
    super(message);
  }
}

function health(
  provider: "opencode" | "groq" | "ollama",
  model: string,
  options: {
    readonly successCount?: number;
    readonly failureCount?: number;
    readonly p50LatencyMs?: number;
    readonly lastSuccessAt?: string;
    readonly lastFailureAt?: string;
    readonly cooldownUntil?: string;
    readonly errorCode?: RouteHealthSnapshot["error_code"];
  },
): RouteHealthSnapshot {
  return {
    provider,
    model,
    success_count: options.successCount ?? 20,
    failure_count: options.failureCount ?? 0,
    p50_latency_ms: options.p50LatencyMs ?? null,
    last_success_at: options.lastSuccessAt ?? null,
    last_failure_at: options.lastFailureAt ?? null,
    cooldown_until: options.cooldownUntil ?? null,
    error_code: options.errorCode ?? null,
    updated_at: "2026-05-13T00:00:00.000Z",
  };
}

function responseFor(providerId: "opencode" | "groq" | "ollama", model: string, content: string): NormalizedChatResponse {
  return {
    id: `${providerId}-response`,
    providerId,
    model,
    message: { role: "assistant", content },
    finishReason: "stop",
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, usageEstimated: false },
  };
}
