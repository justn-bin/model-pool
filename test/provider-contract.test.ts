import { NormalizedProviderError } from "../src/core/index.js";
import { createProviderError } from "../src/providers/base.js";
import { FakeProvider } from "../src/providers/fake.js";
import type { NormalizedChatRequest, UsageInfo } from "../src/core/index.js";

const request: NormalizedChatRequest = {
  model: "fake-chat",
  messages: [{ role: "user", content: "Hello" }],
};

describe("provider-contract", () => {
  it("returns normalized model, capability, message, and usage data", async () => {
    const provider = new FakeProvider({ responseText: "Hello from fake" });

    const state = await provider.getState();
    const models = await provider.listModels();
    const response = await provider.chat(request);

    expect(provider.capabilities).toContain("chat");
    expect(state.status).toBe("ready");
    expect(models).toEqual([
      {
        id: "fake-chat",
        name: "Fake Chat",
        capabilities: ["chat"],
      },
    ]);
    expect(response).toMatchObject({
      model: "fake-chat",
      providerId: "fake",
      finishReason: "stop",
      message: {
        role: "assistant",
        content: "Hello from fake",
      },
      usage: {
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 4,
        usageEstimated: false,
      },
    });
  });

  it("preserves normalized provider errors", async () => {
    const provider = new FakeProvider({
      error: createProviderError({
        providerId: "fake",
        code: "AUTH_FAILED",
        message: "Invalid fake credentials",
        statusCode: 401,
      }),
    });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "fake",
      code: "AUTH_FAILED",
      message: "Invalid fake credentials",
      retryable: false,
      statusCode: 401,
    });
  });

  it("normalizes timeout-like failures", async () => {
    const provider = new FakeProvider({ error: new Error("request timed out") });

    await expect(provider.chat(request)).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "fake",
      code: "TIMEOUT",
      retryable: true,
    });
  });

  it("normalizes aborted requests as timeouts", async () => {
    const provider = new FakeProvider();
    const controller = new AbortController();
    controller.abort();

    await expect(provider.chat(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "NormalizedProviderError",
      providerId: "fake",
      code: "TIMEOUT",
      retryable: true,
    });
  });

  it("supports exact usage counts", async () => {
    const exactUsage: UsageInfo = {
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      usageEstimated: false,
    };
    const provider = new FakeProvider({ usage: exactUsage });

    const response = await provider.chat(request);

    expect(response.usage).toEqual(exactUsage);
  });

  it("supports estimated usage counts", async () => {
    const estimatedUsage: UsageInfo = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      usageEstimated: true,
    };
    const provider = new FakeProvider({ usage: estimatedUsage });

    const response = await provider.chat(request);

    expect(response.usage).toEqual(estimatedUsage);
  });

  it("exposes normalized error categories required by adapters", () => {
    const codes: readonly NormalizedProviderError["code"][] = [
      "MISSING_CREDENTIALS",
      "AUTH_FAILED",
      "RATE_LIMIT",
      "QUOTA_EXCEEDED",
      "MODEL_UNAVAILABLE",
      "TIMEOUT",
      "MALFORMED_RESPONSE",
      "PROVIDER_UNAVAILABLE",
      "POLICY_ERROR",
      "CONFIG_ERROR",
      "NOT_IMPLEMENTED",
      "UNKNOWN",
    ];

    expect(codes).toHaveLength(12);
    expect(codes.every((code) => code === code.toUpperCase())).toBe(true);
  });
});
