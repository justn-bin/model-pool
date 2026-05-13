import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { parseArgs, runCli } from "../../src/cli/commands.js";
import { SQLiteLedgerStore } from "../../src/ledger/index.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const mockConfig = path.join(projectRoot, "fixtures", "config.mock.yaml");
type RouteCandidateBody = {
  readonly providerId: string;
  readonly reasons: Array<{ readonly code: string }>;
};

const secretValue = "ghp_exampletokenexampletoken1234567890";

describe("cli", () => {
  it("initializes a default config file", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-init-"));
    const result = await runCli(["init"], { cwd, env: {} });
    const written = await readFile(path.join(cwd, ".modelpool", "config.yaml"), "utf8");

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output ?? "{}")).toMatchObject({ initialized: true });
    expect(written).toContain("ledgerPath: .modelpool/ledger.sqlite");
  });

  it("lists configured models using OpenAI-compatible shape", async () => {
    const result = await runCli(["models"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const body = JSON.parse(result.output ?? "{}") as { object: string; data: Array<{ id: string }> };

    expect(result.exitCode).toBe(0);
    expect(body.object).toBe("list");
    expect(body.data.map((model) => model.id)).toEqual(["modelpool/free", "modelpool/fast", "modelpool/balanced", "modelpool/capable", "mock-chat"]);
  });

  it("parses a standalone separator before options", () => {
    expect(parseArgs(["--", "--port", "11435"])).toMatchObject({
      command: "serve",
      port: 11435,
      options: { port: "11435" },
    });
  });

  it("reports status and doctor without live provider credentials", async () => {
    const status = await runCli(["status"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const doctorConfig = await writeDoctorConfig("http://127.0.0.1:9");
    const doctor = await runCli(["doctor"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: doctorConfig } });

    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.output ?? "{}")).toMatchObject({
      ok: true,
      command: "status",
      defaultProfile: "default",
      routes: {
        "modelpool/free": { available: true },
        "modelpool/fast": { available: true },
        "modelpool/balanced": { available: true },
        "modelpool/capable": { available: true },
      },
      health: expect.any(Array),
      cooldowns: expect.any(Array),
    });
    expect(doctor.exitCode).toBe(0);
    expect(JSON.parse(doctor.output ?? "{}")).toMatchObject({
      ok: true,
      command: "doctor",
      probe: {
        enabled: false,
        defaultEnabled: false,
        quotaNotice: expect.stringContaining("consume provider quota"),
        results: [],
      },
    });
  });

  it("runs active doctor probes only when --probe is set", async () => {
    const configPath = await writeDoctorConfig("http://modelpool.mock");
    const result = await runCli(["doctor", "--probe", "--json"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: configPath } });
    const body = JSON.parse(result.output ?? "{}") as {
      readonly probe: {
        readonly enabled: boolean;
        readonly defaultEnabled: boolean;
        readonly quotaNotice: string;
        readonly results: Array<{ readonly provider: string; readonly model: string; readonly ok: boolean; readonly latencyMs: number }>;
      };
    };
    const serialized = JSON.stringify(body);

    expect(result.exitCode).toBe(0);
    expect(body.probe.enabled).toBe(true);
    expect(body.probe.defaultEnabled).toBe(false);
    expect(body.probe.quotaNotice).toContain("consume provider quota");
    expect(body.probe.results).toEqual([
      expect.objectContaining({ provider: "ollama", model: "mock-chat", ok: true, latencyMs: expect.any(Number) }),
    ]);
    expect(serialized).not.toContain("Reply with exactly: ok");
    expect(serialized).not.toContain("mock response from model-pool");

    const ledger = await SQLiteLedgerStore.open({ path: path.join(path.dirname(configPath), "ledger.sqlite") });
    expect(ledger.getRequestLogs()).toEqual([]);
    await ledger.close();
  });

  it("explains routes and reports scan usage through normalized errors", async () => {
    const explain = await runCli(["route", "explain", "--model", "modelpool/free"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const scan = await runCli(["scan"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });

    expect(explain.exitCode).toBe(0);
    expect(JSON.parse(explain.output ?? "{}")).toMatchObject({ eligibleCandidates: [expect.objectContaining({ providerId: "ollama" })] });
    expect(scan.exitCode).toBe(2);
    expect(JSON.parse(scan.output ?? "{}")).toMatchObject({ error: { code: "CONFIG_ERROR" } });
  });

  it("scans a file and redacts all supported secret types", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-scan-"));
    const inputPath = path.join(cwd, "secrets.txt");
    const secretPayload = [
      "MY_SECRET_KEY=supersecretvalue123",
      "sk-abc123def456ghi789jkl012",
      "ghp_exampletokenexampletoken1234567890",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
      "AKIAIOSFODNN7EXAMPLE",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----",
    ].join("\n");
    await writeFile(inputPath, secretPayload);

    const scan = await runCli(["scan", inputPath], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const body = JSON.parse(scan.output ?? "{}") as { findings: Array<{ type: string; match: string }>; redacted: string };
    const serialized = JSON.stringify(body);

    expect(scan.exitCode).toBe(0);
    expect(body.findings.map((finding) => finding.type).sort()).toEqual([
      "aws_access_key",
      "env_key",
      "github_token",
      "jwt",
      "openai_key",
      "ssh_private_key",
    ]);
    expect(body.findings.every((finding) => finding.match.includes("REDACTED"))).toBe(true);
    expect(serialized).not.toContain("supersecretvalue123");
    expect(serialized).not.toContain("exampletoken");
    expect(serialized).not.toContain("abc123def456ghi789jkl012");
    expect(serialized).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
  });

  it("runs a prompt through the configured mock provider", async () => {
    const result = await runCli(["run", "hello"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const body = JSON.parse(result.output ?? "{}") as { response: { providerId: string; message: { content: string } } };

    expect(result.exitCode).toBe(0);
    expect(body.response.providerId).toBe("ollama");
    expect(body.response.message.content).toBe("mock response from model-pool");
  });

  it("routes modelpool/free CLI alias through the default profile model", async () => {
    const result = await runCli(["run", "--model", "modelpool/free", "hello"], { cwd: projectRoot, env: { MODELPOOL_CONFIG: mockConfig } });
    const body = JSON.parse(result.output ?? "{}") as {
      response: { providerId: string; model: string; message: { content: string } };
      route: { exactModel: boolean; selected?: { providerId: string; modelId: string } };
    };

    expect(result.exitCode).toBe(0);
    expect(body.response.providerId).toBe("ollama");
    expect(body.response.model).toBe("mock-chat");
    expect(body.response.message.content).toBe("mock response from model-pool");
    expect(body.route.exactModel).toBe(false);
    expect(body.route.selected).toEqual({ providerId: "ollama", modelId: "mock-chat" });
  });

  it("reports privacy-safe usage JSON", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-usage-"));
    const ledgerPath = path.join(cwd, "usage-ledger.sqlite");
    const prompt = "usage prompt must not be stored";
    await runCli(["run", prompt], {
      cwd: projectRoot,
      env: { MODELPOOL_CONFIG: mockConfig, MODELPOOL_LEDGER: ledgerPath },
    });

    const result = await runCli(["usage", "--json"], {
      cwd: projectRoot,
      env: { MODELPOOL_CONFIG: mockConfig, MODELPOOL_LEDGER: ledgerPath },
    });
    const body = JSON.parse(result.output ?? "{}");
    const serialized = JSON.stringify(body);

    expect(result.exitCode).toBe(0);
    expect(body).toMatchObject({ requestsTotal: 1, failuresTotal: 0, cooldownsTotal: 0 });
    expect(body.byProvider.ollama).toEqual({ requests: 1, failures: 0, cooldowns: 0 });
    expect(serialized).not.toContain(prompt);
    expect(serialized).not.toContain("mock response from model-pool");
  });

  it("persists ledger rows for CLI run route execution", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-ledger-"));
    const ledgerPath = path.join(cwd, "run-ledger.sqlite");
    const prompt = "hello ledger from cli";
    const result = await runCli(["run", prompt], {
      cwd: projectRoot,
      env: { MODELPOOL_CONFIG: mockConfig, MODELPOOL_LEDGER: ledgerPath },
    });

    expect(result.exitCode).toBe(0);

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

  it("upgrades secret run prompts and blocks external providers", async () => {
    const configPath = await writeRemoteEligibleConfig();
    const result = await runCli(["run", "--model", "mock-chat", `GITHUB_TOKEN=${secretValue}`], {
      cwd: projectRoot,
      env: { MODELPOOL_CONFIG: configPath },
    });
    const body = JSON.parse(result.output ?? "{}") as {
      response: { readonly providerId: string };
      route: {
        readonly privacy: string;
        readonly selected?: { readonly providerId: string; readonly modelId: string };
        readonly candidates: RouteCandidateBody[];
      };
    };
    const serialized = JSON.stringify(body);

    expect(result.exitCode).toBe(0);
    expect(body.response.providerId).toBe("ollama");
    expect(body.route.privacy).toBe("secret");
    expect(body.route.selected).toEqual({ providerId: "ollama", modelId: "mock-chat" });
    expect(candidate(body.route.candidates, "opencode")?.reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
    expect(candidate(body.route.candidates, "groq")?.reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRIVACY_BLOCKED" })]));
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain("exampletoken");
  });
});

async function writeDoctorConfig(baseUrl: string) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-doctor-"));
  const configPath = path.join(cwd, "config.yaml");
  await writeFile(configPath, stringifyYaml({
    ledgerPath: path.join(cwd, "ledger.sqlite"),
    server: { port: 4545 },
    providers: {
      ollama: { enabled: true, baseUrl, models: ["mock-chat"] },
    },
    profiles: {
      default: { providers: ["ollama"], model: "mock-chat", fallbackModels: [] },
    },
    routing: { defaultProfile: "default", maxAttempts: 1 },
    privacy: { sensitivity: "private", allowLogging: false },
    modelRegistry: [
      { id: "mock-chat", provider: "ollama", capabilities: ["chat"], experimental: false },
    ],
  }));

  return configPath;
}

async function writeRemoteEligibleConfig() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-cli-secret-run-"));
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

function candidate(candidates: readonly RouteCandidateBody[], providerId: string) {
  return candidates.find((entry) => entry.providerId === providerId);
}
