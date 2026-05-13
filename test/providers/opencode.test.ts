import { readFile } from "node:fs/promises";
import path from "node:path";
import { OpenCodeProvider } from "../../src/providers/opencode.js";
import type { NormalizedChatRequest } from "../../src/core/index.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixturePath = (name: string) => path.join(projectRoot, "fixtures", "opencode", name);
const configuredModel = "configured-opencode-model";

const request: NormalizedChatRequest = {
  model: configuredModel,
  messages: [{ role: "user", content: "Hello", name: "ignored-name" }],
};

const registry = [
  {
    id: configuredModel,
    name: "Configured OpenCode Model",
    provider: "opencode",
    capabilities: ["chat", "json-mode"] as const,
    contextWindow: 8192,
    maxOutputTokens: 1024,
    experimental: true,
  },
];

describe("OpenCodeProvider", () => {
  it("sends configured OpenAI-compatible chat requests and normalizes responses", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const provider = createProvider({
      fetch: async (url, init) => {
        calls.push({ url: url.toString(), init });
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    const response = await provider.chat({
      ...request,
      temperature: 0.2,
      maxOutputTokens: 64,
      stop: ["</s>"],
      responseFormat: "json",
      metadata: {
        unverified_provider_option: true,
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://configured-opencode.test/openai/v1/chat/completions");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({
      authorization: "Bearer test",
      "content-type": "application/json",
    });
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      model: configuredModel,
      messages: [{ role: "user", content: "Hello" }],
      stream: false,
      temperature: 0.2,
      max_tokens: 64,
      stop: ["</s>"],
      response_format: { type: "json_object" },
    });
    expect(response).toMatchObject({
      id: "chatcmpl-opencode-test",
      model: configuredModel,
      providerId: "opencode",
      finishReason: "stop",
      message: {
        role: "assistant",
        content: "Hello from configured OpenCode",
      },
      usage: {
        inputTokens: 3,
        outputTokens: 4,
        totalTokens: 7,
        usageEstimated: false,
      },
      metadata: {
        remote: true,
        source: "opencode-openai-compatible-subset",
        systemFingerprint: "fp_configured",
      },
    });
  });

  it("lists configured registry models without remote fetch by default", async () => {
    let calls = 0;
    const provider = createProvider({
      fetch: async () => {
        calls += 1;
        return jsonResponse(await readFixture("models.success.json"));
      },
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: configuredModel,
        name: "Configured OpenCode Model",
        capabilities: ["chat", "json-mode"],
        contextWindow: 8192,
        maxOutputTokens: 1024,
        metadata: {
          remote: true,
          experimental: true,
          source: "opencode-configured-registry",
        },
      },
    ]);
    expect(calls).toBe(0);
  });

  it("optionally fetches model list only when base URL and auth are configured", async () => {
    const provider = createProvider({
      fetchRemoteModels: true,
      fetch: async (url, init) => {
        expect(url.toString()).toBe("https://configured-opencode.test/openai/v1/models");
        expect(init?.method).toBe("GET");
        expect(init?.headers).toEqual({ authorization: "Bearer test" });
        return jsonResponse(await readFixture("models.success.json"));
      },
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: configuredModel,
        name: configuredModel,
        capabilities: ["chat"],
        contextWindow: 8192,
        maxOutputTokens: 1024,
        metadata: {
          remote: true,
          source: "opencode-openai-compatible-subset-models",
          ownedBy: "configured-fixture",
          created: 1778620800,
        },
      },
    ]);
  });

  it("returns config error without HTTP when baseURL is missing", async () => {
    let calls = 0;
    const provider = new OpenCodeProvider({
      enabled: true,
      experimental: true,
      apiKeyEnv: "OPENCODE_API_KEY",
      env: { OPENCODE_API_KEY: "test" },
      models: [configuredModel],
      modelRegistry: registry,
      fetch: async () => {
        calls += 1;
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "CONFIG_ERROR",
      retryable: false,
      message: expect.stringContaining("baseURL"),
    });
    expect(calls).toBe(0);
  });

  it("returns missing credentials without HTTP when configured apiKeyEnv is absent", async () => {
    let calls = 0;
    const provider = createProvider({
      apiKeyEnv: "CUSTOM_OPENCODE_KEY",
      env: {},
      fetch: async () => {
        calls += 1;
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "MISSING_CREDENTIALS",
      retryable: false,
      message: expect.stringContaining("CUSTOM_OPENCODE_KEY"),
    });
    expect(calls).toBe(0);
  });

  it("refuses an unconfigured model without HTTP", async () => {
    let calls = 0;
    const provider = createProvider({
      fetch: async () => {
        calls += 1;
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    await expect(provider.chat({ ...request, model: "unconfigured-model" })).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "MODEL_UNAVAILABLE",
      retryable: false,
    });
    expect(calls).toBe(0);
  });

  it.each([401, 403])("normalizes HTTP %i as non-retryable auth failure", async (status) => {
    const provider = createProvider({
      fetch: async () => new Response(JSON.stringify({ error: { message: "auth failed" } }), { status }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "AUTH_FAILED",
      retryable: false,
      statusCode: status,
    });
  });

  it("normalizes rate limits with Retry-After cooldown metadata", async () => {
    const provider = createProvider({
      fetch: async () => new Response(JSON.stringify({ error: { message: "too many requests" } }), {
        status: 429,
        headers: { "retry-after": "3" },
      }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "RATE_LIMIT",
      retryable: true,
      statusCode: 429,
      metadata: {
        cooldownMs: expect.any(Number),
        cooldownUntil: expect.any(String),
      },
    });

    try {
      await provider.chat(request);
    } catch (error) {
      const metadata = error instanceof Error && "metadata" in error
        ? error.metadata as { readonly cooldownMs?: number; readonly cooldownUntil?: string }
        : undefined;
      expect(metadata?.cooldownMs).toBeGreaterThanOrEqual(3_000);
      expect(Date.parse(metadata?.cooldownUntil ?? "")).not.toBeNaN();
    }
  });

  it("normalizes generic quota payloads without claiming provider-specific shape", async () => {
    const provider = createProvider({
      fetch: async () => new Response(JSON.stringify({
        error: {
          message: "quota exceeded for account",
        },
      }), { status: 429 }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "QUOTA_EXCEEDED",
      retryable: false,
      statusCode: 429,
    });
  });

  it("normalizes malformed chat responses", async () => {
    const provider = createProvider({
      fetch: async () => jsonResponse({ id: "chatcmpl-bad", choices: [] }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "MALFORMED_RESPONSE",
    });
  });

  it("normalizes aborted requests as timeouts", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = createProvider({
      fetch: async () => jsonResponse(await readFixture("chat.success.json")),
    });

    await expect(provider.chat(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "TIMEOUT",
      retryable: true,
    });
  });

  it("normalizes request timeout aborts", async () => {
    const provider = createProvider({
      timeoutMs: 1,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")));
      }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "opencode",
      code: "TIMEOUT",
      retryable: true,
    });
  });
});

function createProvider(overrides: ConstructorParameters<typeof OpenCodeProvider>[0] = {}) {
  return new OpenCodeProvider({
    enabled: true,
    experimental: true,
    baseURL: "https://configured-opencode.test/openai/v1/",
    apiKeyEnv: "OPENCODE_API_KEY",
    env: { OPENCODE_API_KEY: "test" },
    models: [configuredModel],
    modelRegistry: registry,
    ...overrides,
  });
}

async function readFixture(name: string) {
  return JSON.parse(await readFile(fixturePath(name), "utf8")) as unknown;
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}
