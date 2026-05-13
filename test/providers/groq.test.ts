import { readFile } from "node:fs/promises";
import path from "node:path";
import { GroqProvider } from "../../src/providers/groq.js";
import type { NormalizedChatRequest } from "../../src/core/index.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixturePath = (name: string) => path.join(projectRoot, "fixtures", "groq", name);

const request: NormalizedChatRequest = {
  model: "llama-3.3-70b-versatile",
  messages: [{ role: "user", content: "Hello", name: "unsupported-name" }],
};

describe("GroqProvider", () => {
  it("sends mocked OpenAI-compatible chat requests and normalizes responses", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const provider = new GroqProvider({
      apiKey: "test",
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
        logprobs: true,
        logit_bias: { "1": 100 },
        top_logprobs: 3,
        n: 2,
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({
      authorization: "Bearer test",
      "content-type": "application/json",
    });
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      model: "llama-3.3-70b-versatile",
      messages: [{ role: "user", content: "Hello" }],
      stream: false,
      temperature: 0.2,
      max_tokens: 64,
      stop: ["</s>"],
      response_format: { type: "json_object" },
    });
    expect(response).toMatchObject({
      id: "chatcmpl-groq-test",
      model: "llama-3.3-70b-versatile",
      providerId: "groq",
      finishReason: "stop",
      message: {
        role: "assistant",
        content: "Hello from Groq",
      },
      usage: {
        inputTokens: 5,
        outputTokens: 4,
        totalTokens: 9,
        usageEstimated: false,
      },
      metadata: {
        remote: true,
        source: "groq-openai-compatible",
        systemFingerprint: "fp_test",
      },
    });
  });

  it("lists models with OpenAI-compatible metadata and configured capabilities", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      baseUrl: "https://api.groq.com/openai/v1/",
      modelCapabilities: {
        "llama-3.3-70b-versatile": ["chat", "json-mode"],
      },
      fetch: async (url, init) => {
        expect(url.toString()).toBe("https://api.groq.com/openai/v1/models");
        expect(init?.method).toBe("GET");
        expect(init?.headers).toEqual({ authorization: "Bearer test" });
        return jsonResponse(await readFixture("models.success.json"));
      },
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "llama-3.3-70b-versatile",
        name: "llama-3.3-70b-versatile",
        capabilities: ["chat", "json-mode"],
        contextWindow: 131072,
        maxOutputTokens: 32768,
        metadata: {
          remote: true,
          source: "groq-models",
          ownedBy: "Meta",
          created: 1778620800,
        },
      },
    ]);
  });

  it("requires credentials and does not perform HTTP when the key is missing", async () => {
    let calls = 0;
    const provider = new GroqProvider({
      apiKey: "",
      fetch: async () => {
        calls += 1;
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "MISSING_CREDENTIALS",
      retryable: false,
    });
    expect(calls).toBe(0);
  });

  it("normalizes Retry-After rate limits into cooldown metadata without retries", async () => {
    let calls = 0;
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: { message: "too many requests" } }), {
          status: 429,
          headers: { "retry-after": "2" },
        });
      },
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "RATE_LIMIT",
      retryable: true,
      statusCode: 429,
      metadata: {
        cooldownMs: expect.any(Number),
        cooldownUntil: expect.any(String),
      },
    });
    expect(calls).toBe(1);

    try {
      await provider.chat(request);
    } catch (error) {
      const metadata = error instanceof Error && "metadata" in error
        ? error.metadata as { readonly cooldownMs?: number; readonly cooldownUntil?: string }
        : undefined;
      expect(metadata?.cooldownMs).toBeGreaterThanOrEqual(2_000);
      expect(Date.parse(metadata?.cooldownUntil ?? "")).not.toBeNaN();
    }
    expect(calls).toBe(2);
  });

  it("leaves cooldown metadata absent when 429 has no Retry-After", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => new Response(JSON.stringify({ error: { message: "too many requests" } }), { status: 429 }),
    });

    try {
      await provider.chat(request);
      expect.unreachable("expected provider to reject");
    } catch (error) {
      expect(error).toMatchObject({
        name: "NormalizedProviderError",
        providerId: "groq",
        code: "RATE_LIMIT",
        retryable: true,
        statusCode: 429,
      });
      expect(error).not.toMatchObject({ metadata: expect.any(Object) });
    }
  });

  it.each([401, 403])("normalizes HTTP %i as non-retryable auth failure", async (status) => {
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => new Response(JSON.stringify({ error: { message: "auth failed" } }), { status }),
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "AUTH_FAILED",
      retryable: false,
      statusCode: status,
    });
  });

  it("normalizes malformed chat responses", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => jsonResponse({ id: "chatcmpl-bad", choices: [] }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "MALFORMED_RESPONSE",
    });
  });

  it("normalizes model unavailable responses distinctly", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "MODEL_UNAVAILABLE",
      retryable: false,
      statusCode: 404,
    });
  });

  it("normalizes provider outage transport failures", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
      },
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "PROVIDER_UNAVAILABLE",
      retryable: true,
    });
  });

  it("normalizes aborted requests as timeouts", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new GroqProvider({
      apiKey: "test",
      fetch: async () => jsonResponse(await readFixture("chat.success.json")),
    });

    await expect(provider.chat(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "TIMEOUT",
      retryable: true,
    });
  });

  it("normalizes request timeout aborts", async () => {
    const provider = new GroqProvider({
      apiKey: "test",
      timeoutMs: 1,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")));
      }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "groq",
      code: "TIMEOUT",
      retryable: true,
    });
  });
});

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
