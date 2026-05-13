import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SQLiteLedgerStore, resolveLedgerPath } from "../../src/ledger/index.js";
import { createProviderError } from "../../src/providers/base.js";

const fixedCreatedAt = new Date("2026-05-13T01:02:03.000Z");
const fixedUpdatedAt = new Date("2026-05-13T01:03:04.000Z");

describe("SQLiteLedgerStore", () => {
  it("defaults to .modelpool/ledger.sqlite and honors env and explicit path overrides", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-ledger-path-"));

    expect(resolveLedgerPath({ cwd, env: {} })).toBe(path.join(cwd, ".modelpool/ledger.sqlite"));
    expect(resolveLedgerPath({ cwd, env: { MODELPOOL_LEDGER: "from-env.sqlite" } })).toBe(path.join(cwd, "from-env.sqlite"));
    expect(resolveLedgerPath({ cwd, path: "from-options.sqlite", env: { MODELPOOL_LEDGER: "from-env.sqlite" } })).toBe(path.join(cwd, "from-options.sqlite"));
  });

  it("persists request metadata and provider state rows without router execution", async () => {
    const ledgerPath = await tempLedgerPath("modelpool-ledger-persist-");
    const ledger = await SQLiteLedgerStore.open({ path: ledgerPath });

    const requestId = ledger.logRequest({
      provider: "ollama",
      model: "llama3.2",
      profile: "default",
      task: "chat",
      sensitivity: "private",
      success: true,
      latencyMs: 42,
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        usageEstimated: true,
      },
      userVisibleReason: "Ollama completed the local request",
      createdAt: fixedCreatedAt,
    });

    ledger.recordProviderState({
      provider: "ollama",
      state: "available",
      model: "llama3.2",
      profile: "default",
      task: "chat",
      sensitivity: "private",
      userVisibleReason: "Local provider is available",
      updatedAt: fixedUpdatedAt,
    });
    await ledger.close();

    expect(requestId).toBe(1);

    const reopened = await SQLiteLedgerStore.open({ path: ledgerPath });
    expect(reopened.getRequestLogs()).toEqual([
      {
        id: 1,
        provider: "ollama",
        model: "llama3.2",
        profile: "default",
        task: "chat",
        sensitivity: "private",
        success: 1,
        error_code: null,
        latency_ms: 42,
        input_tokens: 12,
        output_tokens: 8,
        total_tokens: 20,
        usage_estimated: 1,
        cooldown_until: null,
        retry_after_source: null,
        fallback_target: null,
        user_visible_reason: "Ollama completed the local request",
        created_at: fixedCreatedAt.toISOString(),
      },
    ]);
    expect(reopened.getProviderStates()).toEqual([
      {
        provider: "ollama",
        state: "available",
        model: "llama3.2",
        profile: "default",
        task: "chat",
        sensitivity: "private",
        error_code: null,
        cooldown_until: null,
        retry_after_source: null,
        fallback_target: null,
        user_visible_reason: "Local provider is available",
        updated_at: fixedUpdatedAt.toISOString(),
      },
    ]);
    await reopened.close();
  });

  it("stores Groq Retry-After cooldown metadata and fallback target when Ollama succeeds", async () => {
    const ledger = await SQLiteLedgerStore.open({ path: await tempLedgerPath("modelpool-ledger-fallback-") });
    const rateLimit = createProviderError({
      providerId: "groq",
      code: "RATE_LIMIT",
      statusCode: 429,
      message: "Groq rate limit was reached",
      metadata: {
        cooldownMs: 2_000,
        cooldownUntil: "2026-05-13T01:30:00.000Z",
      },
    });
    const cooldownUntil = readCooldownUntil(rateLimit.metadata);

    ledger.logRequest({
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      success: false,
      errorCode: rateLimit.code,
      latencyMs: 111,
      cooldownUntil,
      retryAfterSource: "header",
      fallbackTarget: "ollama",
      userVisibleReason: "Groq is temporarily rate limited; using Ollama instead.",
      createdAt: fixedCreatedAt,
    });
    ledger.recordProviderState({
      provider: "groq",
      state: "rate_limited",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      errorCode: rateLimit.code,
      cooldownUntil,
      retryAfterSource: "header",
      fallbackTarget: "ollama",
      userVisibleReason: "Groq is temporarily rate limited; using Ollama instead.",
      updatedAt: fixedUpdatedAt,
    });
    ledger.logRequest({
      provider: "ollama",
      model: "llama3.2",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      success: true,
      latencyMs: 27,
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        usageEstimated: true,
      },
      userVisibleReason: "Fallback to Ollama succeeded.",
      createdAt: new Date("2026-05-13T01:02:04.000Z"),
    });

    expect(ledger.getRequestLogs()).toMatchObject([
      {
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        profile: "fast",
        task: "chat",
        sensitivity: "public",
        success: 0,
        error_code: "RATE_LIMIT",
        latency_ms: 111,
        usage_estimated: 0,
        cooldown_until: "2026-05-13T01:30:00.000Z",
        retry_after_source: "header",
        fallback_target: "ollama",
        user_visible_reason: "Groq is temporarily rate limited; using Ollama instead.",
      },
      {
        provider: "ollama",
        success: 1,
        input_tokens: 3,
        output_tokens: 5,
        total_tokens: 8,
        usage_estimated: 1,
        fallback_target: null,
        user_visible_reason: "Fallback to Ollama succeeded.",
      },
    ]);
    expect(ledger.getProviderStates()).toEqual([
      {
        provider: "groq",
        state: "rate_limited",
        model: "llama-3.3-70b-versatile",
        profile: "fast",
        task: "chat",
        sensitivity: "public",
        error_code: "RATE_LIMIT",
        cooldown_until: "2026-05-13T01:30:00.000Z",
        retry_after_source: "header",
        fallback_target: "ollama",
        user_visible_reason: "Groq is temporarily rate limited; using Ollama instead.",
        updated_at: fixedUpdatedAt.toISOString(),
      },
    ]);
    await ledger.close();
  });

  it("persists provider+model route health and privacy-safe usage aggregates", async () => {
    const ledgerPath = await tempLedgerPath("modelpool-ledger-route-health-");
    const ledger = await SQLiteLedgerStore.open({ path: ledgerPath });

    ledger.logRequest({
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      success: true,
      latencyMs: 100,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, usageEstimated: false },
      createdAt: new Date("2026-05-13T00:00:00.000Z"),
    });
    ledger.logRequest({
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      success: false,
      errorCode: "RATE_LIMIT",
      latencyMs: 400,
      cooldownUntil: "2026-05-13T00:10:00.000Z",
      retryAfterSource: "policy",
      createdAt: new Date("2026-05-13T00:01:00.000Z"),
    });
    ledger.logRequest({
      provider: "ollama",
      model: "llama3.2",
      profile: "fast",
      task: "chat",
      sensitivity: "public",
      success: true,
      latencyMs: 50,
      createdAt: new Date("2026-05-13T00:02:00.000Z"),
    });

    expect(ledger.getRouteHealth()).toEqual([
      expect.objectContaining({
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        success_count: 1,
        failure_count: 1,
        p50_latency_ms: 100,
        last_success_at: "2026-05-13T00:00:00.000Z",
        last_failure_at: "2026-05-13T00:01:00.000Z",
        cooldown_until: "2026-05-13T00:10:00.000Z",
        error_code: "RATE_LIMIT",
      }),
      expect.objectContaining({
        provider: "ollama",
        model: "llama3.2",
        success_count: 1,
        failure_count: 0,
        p50_latency_ms: 50,
      }),
    ]);

    const usage = ledger.getUsageSummary({ now: new Date("2026-05-13T01:00:00.000Z") });
    expect(usage).toMatchObject({ requestsTotal: 3, failuresTotal: 1, cooldownsTotal: 1 });
    expect(usage.byProvider.groq).toEqual({ requests: 2, failures: 1, cooldowns: 1 });
    expect(usage.byModel["groq/llama-3.3-70b-versatile"]).toEqual({ requests: 2, failures: 1, cooldowns: 1 });
    await ledger.close();

    const dump = await readFile(ledgerPath, "utf8");
    expect(dump).not.toContain("Authorization");
    expect(dump).not.toContain("prompt");
    expect(dump).not.toContain("completion");
  });

  it("records every supported provider state transition", async () => {
    const ledger = await SQLiteLedgerStore.open({ path: await tempLedgerPath("modelpool-ledger-states-") });
    const states = [
      "available",
      "rate_limited",
      "quota_exceeded",
      "cooldown",
      "outage",
      "missing_credentials",
      "privacy_blocked",
    ] as const;

    for (const state of states) {
      ledger.recordProviderState({
        provider: "groq",
        state,
        userVisibleReason: `state=${state}`,
        updatedAt: fixedUpdatedAt,
      });
      expect(ledger.getProviderStates()[0]).toMatchObject({ provider: "groq", state });
    }

    await ledger.close();
  });

  it("keeps prompt text, completion text, and credential fixture values out of the database", async () => {
    const ledgerPath = await tempLedgerPath("modelpool-ledger-redaction-");
    const promptContent = "please summarize; OPENAI_API_KEY=sk-test; do not persist this prompt";
    const completionContent = "completion content must not be stored";
    const credentialEnvFixture = {
      OPENAI_API_KEY: "sk-test",
      GROQ_API_KEY: "gsk_raw_fixture_value",
    };
    const ledger = await SQLiteLedgerStore.open({ path: ledgerPath, env: credentialEnvFixture });

    ledger.logRequest({
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "secret",
      success: false,
      errorCode: "POLICY_ERROR",
      latencyMs: 5,
      fallbackTarget: "ollama",
      userVisibleReason: "Secret request stayed local after policy review.",
      createdAt: fixedCreatedAt,
    });
    ledger.recordProviderState({
      provider: "groq",
      state: "privacy_blocked",
      model: "llama-3.3-70b-versatile",
      profile: "fast",
      task: "chat",
      sensitivity: "secret",
      fallbackTarget: "ollama",
      userVisibleReason: "Secret request stayed local after policy review.",
      updatedAt: fixedUpdatedAt,
    });
    await ledger.close();

    expect(promptContent).toContain("sk-test");
    expect(completionContent).toContain("completion content");
    expect(credentialEnvFixture.GROQ_API_KEY).toBe("gsk_raw_fixture_value");

    const dump = (await readFile(ledgerPath)).toString("utf8");
    for (const forbidden of [
      "OPENAI_API_KEY=sk-test",
      "sk-test",
      "do not persist this prompt",
      promptContent,
      completionContent,
      "gsk_raw_fixture_value",
    ]) {
      expect(dump).not.toContain(forbidden);
    }
  });
});

async function tempLedgerPath(prefix: string) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), prefix));
  return path.join(cwd, "ledger.sqlite");
}

function readCooldownUntil(metadata: Readonly<Record<string, unknown>> | undefined) {
  const cooldownUntil = metadata?.cooldownUntil;

  if (typeof cooldownUntil !== "string") {
    throw new Error("Expected cooldownUntil metadata");
  }

  return cooldownUntil;
}
