import { routeChat } from "../../src/core/index.js";
import type { ModelPoolConfig } from "../../src/config/index.js";
import { FakeProvider } from "../../src/providers/fake.js";
import { createProviderError } from "../../src/providers/base.js";

const config: ModelPoolConfig = {
  ledgerPath: ".modelpool/e2e.sqlite",
  server: { port: 4545 },
  providers: {
    opencode: { enabled: true, apiKey: "opencode-token", baseUrl: "http://modelpool.mock", models: ["opencode-chat"] },
    groq: { enabled: true, apiKey: "groq-token", baseUrl: "http://modelpool.mock", models: ["llama-3.3-70b-versatile"] },
    ollama: { enabled: true, baseUrl: "http://modelpool.mock", models: ["llama3.2"] },
  },
  profiles: {
    default: { providers: ["opencode", "groq", "ollama"], fallbackModels: [] },
  },
  routing: { defaultProfile: "default", maxAttempts: 3 },
  privacy: { sensitivity: "public", allowLogging: false },
  modelRegistry: [
    { id: "opencode-chat", provider: "opencode", capabilities: ["chat"], experimental: true },
    { id: "llama-3.3-70b-versatile", provider: "groq", capabilities: ["chat"], experimental: false },
    { id: "llama3.2", provider: "ollama", capabilities: ["chat"], experimental: false },
  ],
};

describe("fallback e2e", () => {
  it("falls back from mocked OpenCode quota failure to mocked Groq success with Ollama available", async () => {
    const result = await routeChat({
      config,
      providers: {
        opencode: new FakeProvider({
          id: "opencode",
          error: createProviderError({ providerId: "opencode", code: "QUOTA_EXCEEDED", message: "mock quota exhausted" }),
        }),
        groq: new FakeProvider({ id: "groq", responseText: "mock groq success" }),
        ollama: new FakeProvider({ id: "ollama", responseText: "mock ollama available" }),
      },
      request: {
        model: "opencode-chat",
        messages: [{ role: "user", content: "hello" }],
      },
      privacy: "public",
      requiredCapabilities: ["chat"],
    });

    expect(result.response.providerId).toBe("groq");
    expect(result.response.message.content).toBe("mock groq success");
    expect(result.explain.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "fallback", providerId: "opencode", code: "QUOTA_EXCEEDED" }),
      expect.objectContaining({ type: "selected", providerId: "groq" }),
    ]));
    expect(result.explain.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "ollama", eligible: true }),
    ]));
  });
});
