import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { createGatewayServer } from "../../src/server.js";

type PolicyCandidateBody = {
  readonly providerId: string;
  readonly eligible: boolean;
  readonly blockReasons?: Array<{ readonly code: string }>;
  readonly reasons?: Array<{ readonly code: string }>;
};

const secretValue = "ghp_exampletokenexampletoken1234567890";

describe("secret policy e2e", () => {
  it("redacts GitHub token-style content and blocks external providers", async () => {
    const configPath = await writePolicyConfig();

    await withServer(configPath, async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/modelpool/policy/check`, {
        model: "mock-chat",
        privacy: "public",
        messages: [{ role: "user", content: `GITHUB_TOKEN=${secretValue}` }],
      });
      const body = await response.json() as {
        allowed: boolean;
        privacy: string;
        redacted: string;
        findings: Array<{ type: string; match: string }>;
        candidates: PolicyCandidateBody[];
      };
      const serialized = JSON.stringify(body);

      expect(response.status).toBe(200);
      expect(body.allowed).toBe(true);
      expect(body.privacy).toBe("secret");
      expect(body.redacted).toBe("GITHUB_TOKEN=***REDACTED***");
      expect(body.findings).toEqual([expect.objectContaining({ type: "env_key", match: "GITHUB_TOKEN=***REDACTED***" })]);
      expect(serialized).not.toContain(secretValue);
      expect(serialized).not.toContain("exampletoken");
      expect(candidate(body.candidates, "ollama")?.eligible).toBe(true);
      expect(candidate(body.candidates, "opencode")?.blockReasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
      expect(candidate(body.candidates, "groq")?.blockReasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
    });
  });

  it("upgrades secret chat completion content and routes only to Ollama", async () => {
    const configPath = await writePolicyConfig();

    await withServer(configPath, async (baseUrl) => {
      const response = await postJson(`${baseUrl}/v1/chat/completions`, {
        model: "mock-chat",
        messages: [{ role: "user", content: `please inspect GITHUB_TOKEN=${secretValue}` }],
      });
      const body = await response.json() as {
        modelpool: {
          provider: string;
          route: {
            privacy: string;
            selected?: { readonly providerId: string; readonly modelId: string };
            candidates: PolicyCandidateBody[];
          };
        };
      };
      const serialized = JSON.stringify(body);

      expect(response.status).toBe(200);
      expect(body.modelpool.provider).toBe("ollama");
      expect(body.modelpool.route.privacy).toBe("secret");
      expect(body.modelpool.route.selected).toEqual({ providerId: "ollama", modelId: "mock-chat" });
      expect(candidate(body.modelpool.route.candidates, "opencode")?.reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
      expect(candidate(body.modelpool.route.candidates, "groq")?.reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
      expect(serialized).not.toContain(secretValue);
      expect(serialized).not.toContain("exampletoken");
    });
  });
});

async function writePolicyConfig() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-secret-policy-"));
  const configPath = path.join(cwd, "config.yaml");
  await writeFile(configPath, stringifyYaml({
    ledgerPath: path.join(cwd, "ledger.sqlite"),
    server: { port: 4545 },
    providers: {
      opencode: { enabled: true, apiKey: "opencode-token", baseUrl: "http://modelpool.mock", models: ["mock-chat"] },
      groq: { enabled: true, apiKey: "groq-token", baseUrl: "http://modelpool.mock", models: ["mock-chat"] },
      ollama: { enabled: true, baseUrl: "http://modelpool.mock", models: ["mock-chat"] },
    },
    profiles: {
      default: { providers: ["opencode", "groq", "ollama"], model: "mock-chat", fallbackModels: [] },
    },
    routing: { defaultProfile: "default", maxAttempts: 3 },
    privacy: { sensitivity: "public", allowLogging: false },
    modelRegistry: [
      { id: "mock-chat", provider: "opencode", capabilities: ["chat"], experimental: true },
      { id: "mock-chat", provider: "groq", capabilities: ["chat"], experimental: false },
      { id: "mock-chat", provider: "ollama", capabilities: ["chat"], experimental: false },
    ],
  }));

  return configPath;
}

async function withServer(configPath: string, run: (baseUrl: string) => Promise<void>) {
  const server = await createGatewayServer({ env: { MODELPOOL_CONFIG: configPath } });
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

function candidate(candidates: readonly PolicyCandidateBody[], providerId: string) {
  return candidates.find((entry) => entry.providerId === providerId);
}
