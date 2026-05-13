import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { ZodError } from "zod";
import { defaultConfig, defaultConfigPath } from "./defaults.js";
import { rawConfigSchema } from "./schema.js";
import type { ModelPoolConfig } from "./schema.js";

export interface ConfigCliOverrides {
  readonly configPath?: string;
  readonly ledgerPath?: string;
  readonly server?: {
    readonly port?: number;
  };
  readonly providers?: Partial<Record<keyof ModelPoolConfig["providers"], Partial<ModelPoolConfig["providers"][keyof ModelPoolConfig["providers"]]>>>;
  readonly routing?: Partial<ModelPoolConfig["routing"]>;
  readonly privacy?: Partial<ModelPoolConfig["privacy"]>;
}

export interface LoadConfigOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cli?: ConfigCliOverrides;
}

export interface LoadedConfig {
  readonly config: ModelPoolConfig;
  readonly configPath: string;
  readonly usedConfigFile: boolean;
}

export class ModelPoolConfigError extends Error {
  public readonly name = "ModelPoolConfigError";
  public readonly code = "CONFIG_ERROR";

  public constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message);

    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const configPath = resolveConfigPath(cwd, env, options.cli);
  const fileConfig = await loadConfigFile(configPath, env);

  const merged = mergeConfigLayers(
    defaultConfig,
    fileConfig,
    envOverrides(env),
    cliOverrides(options.cli),
  );

  const config = validateConfig(merged);

  return {
    config,
    configPath,
    usedConfigFile: fileConfig !== undefined,
  };
}

export function resolveConfigPath(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  cli: Pick<ConfigCliOverrides, "configPath"> = {},
) {
  const configuredPath = cli.configPath ?? env.MODELPOOL_CONFIG ?? defaultConfigPath;
  return path.resolve(cwd, configuredPath);
}

export function interpolateEnv(input: string, env: NodeJS.ProcessEnv = process.env) {
  return input.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name: string) => {
    const value = env[name];

    if (value === undefined || value === "") {
      throw new ModelPoolConfigError(`Missing environment variable for config interpolation: ${name}`);
    }

    return value;
  });
}

async function loadConfigFile(configPath: string, env: NodeJS.ProcessEnv) {
  if (!(await fileExists(configPath))) {
    return undefined;
  }

  try {
    const raw = await readFile(configPath, "utf8");
    const interpolated = interpolateEnv(raw, env);
    const parsed = parseYaml(interpolated) as unknown;

    if (parsed === null || parsed === undefined) {
      return {};
    }

    if (!isRecord(parsed)) {
      throw new ModelPoolConfigError("Config file must contain a YAML mapping at the top level");
    }

    return parsed;
  } catch (error) {
    if (error instanceof ModelPoolConfigError) {
      throw error;
    }

    throw new ModelPoolConfigError(`Failed to read config file: ${configPath}`, { cause: error });
  }
}

async function fileExists(filePath: string) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function envOverrides(env: NodeJS.ProcessEnv) {
  const overrides: Record<string, unknown> = {};

  if (env.MODELPOOL_LEDGER) {
    overrides.ledgerPath = env.MODELPOOL_LEDGER;
  }

  if (env.MODELPOOL_SERVER_PORT) {
    const port = Number(env.MODELPOOL_SERVER_PORT);

    if (!Number.isInteger(port)) {
      throw new ModelPoolConfigError("MODELPOOL_SERVER_PORT must be an integer");
    }

    overrides.server = { port };
  }

  const providers: Record<string, unknown> = {};

  if (env.OPENCODE_API_KEY) {
    providers.opencode = { apiKey: env.OPENCODE_API_KEY };
  }

  if (env.GROQ_API_KEY) {
    providers.groq = { apiKey: env.GROQ_API_KEY };
  }

  if (Object.keys(providers).length > 0) {
    overrides.providers = providers;
  }

  return overrides;
}

function cliOverrides(cli: ConfigCliOverrides = {}) {
  const overrides: Record<string, unknown> = {};

  if (cli.ledgerPath !== undefined) {
    overrides.ledgerPath = cli.ledgerPath;
  }

  if (cli.server?.port !== undefined) {
    overrides.server = { port: cli.server.port };
  }

  if (cli.providers !== undefined) {
    overrides.providers = cli.providers;
  }

  if (cli.routing !== undefined) {
    overrides.routing = cli.routing;
  }

  if (cli.privacy !== undefined) {
    overrides.privacy = cli.privacy;
  }

  return overrides;
}

function mergeConfigLayers(...layers: readonly unknown[]) {
  return layers.reduce<Record<string, unknown>>((merged, layer) => deepMerge(merged, layer), {});
}

function deepMerge(base: unknown, override: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = isRecord(base) ? { ...base } : {};

  if (!isRecord(override)) {
    return result;
  }

  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      continue;
    }

    const current = result[key];
    result[key] = isRecord(current) && isRecord(value) ? deepMerge(current, value) : value;
  }

  return result;
}

function validateConfig(config: unknown) {
  try {
    return rawConfigSchema.parse(config);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ModelPoolConfigError(`Invalid config: ${formatZodError(error)}`, { cause: error });
    }

    throw error;
  }
}

function formatZodError(error: ZodError) {
  return error.issues
    .map((issue) => {
      const pathText = issue.path.length > 0 ? issue.path.join(".") : "config";
      return `${pathText}: ${issue.message}`;
    })
    .join("; ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
