import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ModelPoolConfigError,
  defaultConfigPath,
  defaultLedgerPath,
  loadConfig,
} from "../../src/config/index.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixturePath = (name: string) => path.join(projectRoot, "fixtures", name);

describe("config loader", () => {
  it("loads a valid YAML config with environment interpolation", async () => {
    const loaded = await loadConfig({
      cwd: projectRoot,
      env: {
        MODELPOOL_CONFIG: fixturePath("config.valid.yaml"),
        GROQ_API_KEY: "configured-for-test",
      },
    });

    expect(loaded.usedConfigFile).toBe(true);
    expect(loaded.configPath).toBe(fixturePath("config.valid.yaml"));
    expect(loaded.config.ledgerPath).toBe(".modelpool/from-file.sqlite");
    expect(loaded.config.server.port).toBe(4000);
    expect(loaded.config.providers.groq?.enabled).toBe(true);
    expect(loaded.config.providers.groq?.apiKey).toBe("configured-for-test");
    expect(loaded.config.routing.maxAttempts).toBe(2);
    expect(loaded.config.privacy.sensitivity).toBe("sensitive");
  });

  it("loads the generated example config with required environment variables", async () => {
    const loaded = await loadConfig({
      cwd: projectRoot,
      env: {
        MODELPOOL_CONFIG: fixturePath("config.example.yaml"),
        GROQ_API_KEY: "test",
        OPENCODE_API_KEY: "test",
      },
    });

    expect(loaded.usedConfigFile).toBe(true);
    expect(loaded.config.providers.opencode?.enabled).toBe(false);
    expect(loaded.config.providers.opencode?.models).toEqual([]);
    expect(loaded.config.profiles.default?.providers).toEqual(["ollama", "groq"]);
    expect(loaded.config.modelRegistry.map((model) => model.provider)).toEqual(["ollama", "groq"]);
  });

  it("rejects providers outside the MVP provider registry", async () => {
    await expect(loadConfig({
      cwd: projectRoot,
      env: {
        MODELPOOL_CONFIG: fixturePath("config.invalid-provider.yaml"),
      },
    })).rejects.toMatchObject({
      name: "ModelPoolConfigError",
      code: "CONFIG_ERROR",
    });
  });

  it("fails clearly when an interpolated environment variable is missing", async () => {
    await expect(loadConfig({
      cwd: projectRoot,
      env: {
        MODELPOOL_CONFIG: fixturePath("config.missing-env.yaml"),
      },
    })).rejects.toThrow("Missing environment variable for config interpolation: GROQ_API_KEY");
  });

  it("applies precedence as CLI flags over env vars over config file over defaults", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-config-"));
    const configFile = path.join(cwd, "config.yaml");
    await writeFile(configFile, [
      "ledgerPath: from-file.sqlite",
      "server:",
      "  port: 3000",
      "providers:",
      "  groq:",
      "    enabled: true",
      "profiles:",
      "  default:",
      "    providers:",
      "      - groq",
      "routing:",
      "  defaultProfile: default",
      "  maxAttempts: 1",
      "privacy:",
      "  sensitivity: public",
      "",
    ].join("\n"));

    const loaded = await loadConfig({
      cwd,
      env: {
        MODELPOOL_CONFIG: configFile,
        MODELPOOL_LEDGER: "from-env.sqlite",
        MODELPOOL_SERVER_PORT: "5000",
        GROQ_API_KEY: "env-provider-token",
      },
      cli: {
        ledgerPath: "from-cli.sqlite",
        server: { port: 6000 },
        privacy: { sensitivity: "secret" },
        providers: {
          groq: { apiKey: "cli-provider-token" },
        },
      },
    });

    expect(loaded.config.ledgerPath).toBe("from-cli.sqlite");
    expect(loaded.config.server.port).toBe(6000);
    expect(loaded.config.providers.groq?.apiKey).toBe("cli-provider-token");
    expect(loaded.config.privacy.sensitivity).toBe("secret");
    expect(loaded.config.routing.maxAttempts).toBe(1);
    expect(loaded.config.providers.ollama?.enabled).toBe(true);
  });

  it("uses documented default paths when overrides are absent", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "modelpool-defaults-"));
    const loaded = await loadConfig({ cwd, env: {} });

    expect(loaded.usedConfigFile).toBe(false);
    expect(loaded.configPath).toBe(path.join(cwd, defaultConfigPath));
    expect(loaded.config.ledgerPath).toBe(defaultLedgerPath);
  });

  it("exposes config failures as normalized config errors", async () => {
    const error = new ModelPoolConfigError("bad config");

    expect(error.name).toBe("ModelPoolConfigError");
    expect(error.code).toBe("CONFIG_ERROR");
  });
});
