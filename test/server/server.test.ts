import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SQLiteLedgerStore } from "../../src/ledger/index.js";
import { createGatewayServer } from "../../src/server.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const mockConfig = path.join(projectRoot, "fixtures", "config.mock.yaml");

describe("gateway server", () => {
  it("serves OpenAI-compatible model list from configured registry", async () => {
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/v1/models`);
      const body = await response.json() as { data: Array<{ id: string; object: string; owned_by: string }> };

      expect(response.status).toBe(200);
      expect(body.data).toEqual([
        { id: "modelpool/free", object: "model", created: 0, owned_by: "modelpool/router" },
        { id: "modelpool/fast", object: "model", created: 0, owned_by: "modelpool/router" },
        { id: "modelpool/balanced", object: "model", created: 0, owned_by: "modelpool/router" },
        { id: "modelpool/capable", object: "model", created: 0, owned_by: "modelpool/router" },
        { id: "mock-chat", object: "model", created: 0, owned_by: "modelpool/ollama" },
      ]);
    });
  });

  it("routes chat completions through the configured mock provider", async () => {
    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/chat/completions`, {
        model: "mock-chat",
        messages: [{ role: "user", content: "hello" }],
      });
      const body = await response.json() as {
        object: string;
        model: string;
        choices: Array<{ message: { role: string; content: string } }>;
        modelpool: { provider: string; route: { selected?: { providerId: string; modelId: string } } };
      };

      expect(response.status).toBe(200);
      expect(body.object).toBe("chat.completion");
      expect(body.model).toBe("mock-chat");
      expect(body.choices[0]?.message).toEqual({ role: "assistant", content: "mock response from model-pool" });
      expect(body.modelpool.provider).toBe("ollama");
      expect(body.modelpool.route.selected).toEqual({ providerId: "ollama", modelId: "mock-chat" });
    });
  });

  it("routes modelpool/free alias through the default profile model", async () => {
    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/chat/completions`, {
        model: "modelpool/free",
        messages: [{ role: "user", content: "hello" }],
      });
      const body = await response.json() as {
        model: string;
        choices: Array<{ message: { content: string } }>;
        modelpool: { provider: string; route: { selected?: { providerId: string; modelId: string } } };
      };

      expect(response.status).toBe(200);
      expect(body.model).toBe("mock-chat");
      expect(body.choices[0]?.message.content).toBe("mock response from model-pool");
      expect(body.modelpool.provider).toBe("ollama");
      expect(body.modelpool.route.selected).toEqual({ providerId: "ollama", modelId: "mock-chat" });
    });
  });

  it("persists ledger rows for server chat completion route execution", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-server-ledger-"));
    const ledgerPath = path.join(cwd, "chat-ledger.sqlite");
    const prompt = "hello ledger from server";

    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/chat/completions`, {
        model: "mock-chat",
        messages: [{ role: "user", content: prompt }],
      });

      expect(response.status).toBe(200);
    }, { MODELPOOL_LEDGER: ledgerPath });

    const ledger = await SQLiteLedgerStore.open({ path: ledgerPath });
    expect(ledger.getRequestLogs()).toEqual([
      expect.objectContaining({
        provider: "ollama",
        model: "mock-chat",
        profile: "default",
        task: "chat",
        sensitivity: "private",
        success: 1,
        error_code: null,
        input_tokens: 2,
        output_tokens: 2,
        total_tokens: 4,
        usage_estimated: 0,
      }),
    ]);
    expect(ledger.getProviderStates()).toEqual([
      expect.objectContaining({
        provider: "ollama",
        state: "available",
        model: "mock-chat",
        profile: "default",
        task: "chat",
        sensitivity: "private",
      }),
    ]);
    await ledger.close();

    const dump = await readFile(ledgerPath, "utf8");
    expect(dump).not.toContain(prompt);
    expect(dump).not.toContain("mock response from model-pool");
  });

  it("rejects stream true chat completions with normalized NOT_IMPLEMENTED", async () => {
    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/chat/completions`, {
        model: "mock-chat",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      });
      const body = await response.json() as { error: { code: string; message: string; type: string; provider: string } };

      expect(response.status).toBe(501);
      expect(body.error).toMatchObject({
        code: "NOT_IMPLEMENTED",
        type: "modelpool_error",
        provider: "modelpool",
      });
      expect(body.error.message).toContain("Streaming chat completions are not supported in model-pool v0.1");
    });
  });

  it("keeps Anthropic-compatible endpoints unsupported in v0.2", async () => {
    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/anthropic/messages`, { model: "mock-chat", messages: [] });
      const body = await response.json() as { error: { code: string; message: string } };

      expect(response.status).toBe(501);
      expect(body.error.code).toBe("NOT_IMPLEMENTED");
      expect(body.error.message).toContain("Endpoint POST /anthropic/messages is not implemented");
    });
  });

  it("returns normalized 501 for unsupported OpenAI endpoints", async () => {
    await withServer(async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/embeddings`, { input: "hello", model: "mock-embedding" });
      const body = await response.json() as { error: { code: string; message: string } };

      expect(response.status).toBe(501);
      expect(body.error.code).toBe("NOT_IMPLEMENTED");
      expect(body.error.message).toContain("Endpoint POST /v1/embeddings is not implemented");
    });
  });

  it("exposes status, route explain, and policy check endpoints", async () => {
    await withServer(async (baseUrl) => {
      const status = await (await fetch(`${baseUrl}/v1/modelpool/status`)).json() as { status: string; providers: Array<{ providerId: string; status: string }>; routes: Record<string, unknown>; health: unknown[] };
      const explain = await (await postJson(`${baseUrl}/v1/modelpool/route/explain`, { model: "mock-chat" })).json() as { eligibleCandidates: Array<{ providerId: string }> };
      const policy = await (await postJson(`${baseUrl}/v1/modelpool/policy/check`, { model: "mock-chat" })).json() as { allowed: boolean };

      expect(status.status).toBe("ok");
      expect(status.providers).toEqual([expect.objectContaining({ providerId: "ollama", status: "ready" })]);
      expect(Object.keys(status.routes)).toEqual(["modelpool/free", "modelpool/fast", "modelpool/balanced", "modelpool/capable"]);
      expect(status.health).toEqual(expect.any(Array));
      expect(explain.eligibleCandidates).toEqual([expect.objectContaining({ providerId: "ollama" })]);
      expect(policy.allowed).toBe(true);
    });
  });
});

async function withServer(run: (baseUrl: string) => Promise<void>, env: NodeJS.ProcessEnv = {}) {
  const server = await createGatewayServer({
    cwd: projectRoot,
    env: { MODELPOOL_CONFIG: mockConfig, ...env },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("Server did not bind to a TCP address");
  }

  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

function postJson(url: string, body: unknown) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
