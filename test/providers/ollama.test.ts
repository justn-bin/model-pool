import { readFile } from "node:fs/promises";
import path from "node:path";
import { OllamaProvider } from "../../src/providers/ollama.js";
import type { NormalizedChatRequest } from "../../src/core/index.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixturePath = (name: string) => path.join(projectRoot, "fixtures", "ollama", name);

const request: NormalizedChatRequest = {
  model: "llama3.2",
  messages: [{ role: "user", content: "Hello" }],
};

describe("OllamaProvider", () => {
  it("sends mocked native chat requests and normalizes responses", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const provider = new OllamaProvider({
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
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://localhost:11434/api/chat");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      model: "llama3.2",
      messages: [{ role: "user", content: "Hello" }],
      stream: false,
      options: {
        temperature: 0.2,
        num_predict: 64,
        stop: ["</s>"],
      },
    });
    expect(response).toMatchObject({
      model: "llama3.2",
      providerId: "ollama",
      finishReason: "stop",
      message: {
        role: "assistant",
        content: "Hello from local Ollama",
      },
      usage: {
        inputTokens: 6,
        outputTokens: 5,
        totalTokens: 11,
        usageEstimated: false,
      },
      metadata: {
        local: true,
        private: true,
        done: true,
      },
    });
  });

  it("lists models with native tags metadata and configured capabilities", async () => {
    const provider = new OllamaProvider({
      baseUrl: "http://localhost:11434",
      modelCapabilities: {
        "llama3.2": ["chat", "json-mode"],
      },
      fetch: async (url, init) => {
        expect(url.toString()).toBe("http://localhost:11434/api/tags");
        expect(init?.method).toBe("GET");
        return jsonResponse(await readFixture("tags.success.json"));
      },
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "llama3.2",
        name: "llama3.2:latest",
        capabilities: ["chat", "json-mode"],
        metadata: {
          local: true,
          private: true,
          source: "ollama-tags",
          modifiedAt: "2026-05-13T00:00:00Z",
          size: 2019393189,
          digest: "sha256:test",
          details: {
            family: "llama",
            parameter_size: "3.2B",
          },
        },
      },
    ]);
  });

  it("does not send authentication by default", async () => {
    const provider = new OllamaProvider({
      fetch: async (_url, init) => {
        expect(init?.headers).toEqual({ "content-type": "application/json" });
        return jsonResponse(await readFixture("chat.success.json"));
      },
    });

    await provider.chat(request);
  });

  it("normalizes missing model 404 with an ollama pull hint", async () => {
    const provider = new OllamaProvider({
      fetch: async () => new Response(JSON.stringify({ error: "model not found" }), { status: 404 }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "ollama",
      code: "MODEL_UNAVAILABLE",
      retryable: false,
      statusCode: 404,
      message: expect.stringContaining("ollama pull llama3.2"),
    });
  });

  it("normalizes missing daemon transport failures", async () => {
    const provider = new OllamaProvider({
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      },
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "ollama",
      code: "PROVIDER_UNAVAILABLE",
      retryable: true,
    });
  });

  it("normalizes malformed chat responses", async () => {
    const provider = new OllamaProvider({
      fetch: async () => jsonResponse({ model: "llama3.2", done: true }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "ollama",
      code: "MALFORMED_RESPONSE",
    });
  });

  it("normalizes aborted requests as timeouts", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new OllamaProvider({
      fetch: async () => jsonResponse(await readFixture("chat.success.json")),
    });

    await expect(provider.chat(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "ollama",
      code: "TIMEOUT",
      retryable: true,
    });
  });

  it("normalizes request timeout aborts", async () => {
    const provider = new OllamaProvider({
      timeoutMs: 1,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")));
      }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "ollama",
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
