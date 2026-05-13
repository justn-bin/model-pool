import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { defaultConfig, defaultConfigPath, loadConfig } from "../config/index.js";
import type { ConfigCliOverrides } from "../config/index.js";
import { NormalizedProviderError, RouteError, routeChat, selectPolicyCandidates } from "../core/index.js";
import type { NormalizedChatRequest, PrivacyClass } from "../core/index.js";
import { SQLiteLedgerStore } from "../ledger/index.js";
import { gatewayError } from "../server/errors.js";
import { startGatewayServer } from "../server/http.js";
import { errorResponse, toOpenAIModels } from "../server/openai.js";
import { createConfiguredProviders } from "../server/providers.js";
import { redactSecrets } from "../scanner/secretScanner.js";

export interface CliResult {
  readonly exitCode: number;
  readonly output?: string;
  readonly keepAlive?: boolean;
}

export async function runCli(argv: readonly string[], io: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {}): Promise<CliResult> {
  const parsed = parseArgs(argv);
  const command = parsed.command;
  const cli = cliOverrides(parsed);
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;

  if (command === "help" || parsed.flags.has("help")) {
    return { exitCode: 0, output: helpText() };
  }

  if (command === "init") {
    const target = path.resolve(cwd, parsed.options.config ?? defaultConfigPath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, stringifyYaml(defaultConfig), { flag: parsed.flags.has("force") ? "w" : "wx" });
    return { exitCode: 0, output: json({ initialized: true, configPath: target }) };
  }

  if (command === "serve") {
    const server = await startGatewayServer({
      cwd,
      env,
      cli,
      ...(parsed.port !== undefined ? { port: parsed.port } : {}),
    });
    const address = server.address();
    const addressText = address && typeof address === "object" ? `http://127.0.0.1:${address.port}` : "unknown";
    return { exitCode: 0, output: `ModelPool gateway listening on ${addressText}`, keepAlive: true };
  }

  const loaded = await loadConfig({ cwd, env, cli });

  if (command === "status" || command === "doctor") {
    return {
      exitCode: 0,
      output: json({
        ok: true,
        command,
        configPath: loaded.configPath,
        usedConfigFile: loaded.usedConfigFile,
        defaultProfile: loaded.config.routing.defaultProfile,
        providers: Object.fromEntries(Object.entries(loaded.config.providers).map(([providerId, provider]) => [providerId, { enabled: provider.enabled }])),
      }),
    };
  }

  if (command === "models") {
    return { exitCode: 0, output: json(toOpenAIModels(loaded.config)) };
  }

  if (command === "scan") {
    const filePath = parsed.positionals[0] ? path.resolve(cwd, parsed.positionals[0]) : undefined;
    if (!filePath) {
      return {
        exitCode: 2,
        output: json(gatewayError("CONFIG_ERROR", "Usage: modelpool scan <file>")),
      };
    }

    let input: string;
    try {
      input = await readFile(filePath, "utf8");
    } catch {
      return {
        exitCode: 2,
        output: json(gatewayError("CONFIG_ERROR", `Could not read scan file: ${filePath}`)),
      };
    }

    const { redacted, findings } = redactSecrets(input);
    return {
      exitCode: 0,
      output: json({ findings, redacted }),
    };
  }

  if (command === "route" && parsed.subcommand === "explain") {
    const model = parsed.options.model ?? loaded.config.profiles[loaded.config.routing.defaultProfile]?.model;
    const selection = selectPolicyCandidates({
      config: loaded.config,
      ...modelRouteOptions(model),
      privacy: parsePrivacy(parsed.options.privacy) ?? loaded.config.privacy.sensitivity,
      requiredCapabilities: ["chat"],
    });
    return { exitCode: 0, output: json(selection) };
  }

  if (command === "run") {
    const providers = createConfiguredProviders(loaded.config);
    const model = parsed.options.model ?? loaded.config.profiles[loaded.config.routing.defaultProfile]?.model;
    const prompt = parsed.positionals.join(" ").trim() || parsed.options.prompt;
    if (!model || !prompt) {
      return {
        exitCode: 2,
        output: json(gatewayError("CONFIG_ERROR", "run requires a model from the active profile or --model, plus a prompt argument or --prompt.")),
      };
    }

    const request: NormalizedChatRequest = {
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
    };
    const scanned = redactSecrets(prompt);
    const privacy: PrivacyClass | undefined = scanned.findings.length > 0 ? "secret" : undefined;

    const ledger = await SQLiteLedgerStore.open({ path: loaded.config.ledgerPath, cwd, env });
    try {
      const result = await routeChat({
        config: loaded.config,
        providers,
        request,
        ledger,
        requiredCapabilities: ["chat"],
        ...modelRouteOptions(model),
        ...(privacy ? { privacy } : {}),
      });
      return { exitCode: 0, output: json({ response: result.response, route: result.explain }) };
    } catch (error) {
      const response = errorResponse(routeErrorToProviderError(error));
      return { exitCode: response.status >= 500 ? 1 : 2, output: json(response.body) };
    } finally {
      await ledger.close();
    }
  }

  return {
    exitCode: 2,
    output: json(gatewayError("NOT_IMPLEMENTED", `CLI command ${command} is not implemented.`)),
  };
}

interface ParsedArgs {
  readonly command: string;
  readonly subcommand?: string;
  readonly options: Readonly<Record<string, string>>;
  readonly flags: ReadonlySet<string>;
  readonly positionals: readonly string[];
  readonly port?: number;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const normalizedArgv = argv.filter((arg) => arg !== "--");
  const command = normalizedArgv[0]?.startsWith("-") || normalizedArgv.length === 0 ? "serve" : normalizedArgv[0] ?? "serve";
  const startIndex = command === "serve" && normalizedArgv[0]?.startsWith("-") ? 0 : 1;
  const subcommand = command === "route" && normalizedArgv[startIndex] && !normalizedArgv[startIndex]?.startsWith("-") ? normalizedArgv[startIndex] : undefined;
  const args = normalizedArgv.slice(subcommand ? startIndex + 1 : startIndex);
  const options: Record<string, string> = {};
  const flags = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }

    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[index + 1];
      if (next && !next.startsWith("--")) {
        options[key] = next;
        index += 1;
      } else {
        flags.add(key);
      }
      continue;
    }

    positionals.push(arg);
  }

  const portValue = options.port;
  const port = portValue ? Number(portValue) : undefined;

  return {
    command,
    ...(subcommand ? { subcommand } : {}),
    options,
    flags,
    positionals,
    ...(Number.isInteger(port) && port !== undefined ? { port } : {}),
  };
}

function cliOverrides(parsed: ParsedArgs): ConfigCliOverrides {
  const privacy = parsePrivacy(parsed.options.privacy);
  return {
    ...(parsed.options.config ? { configPath: parsed.options.config } : {}),
    ...(parsed.options.ledger ? { ledgerPath: parsed.options.ledger } : {}),
    ...(parsed.port ? { server: { port: parsed.port } } : {}),
    ...(privacy ? { privacy: { sensitivity: privacy } } : {}),
  };
}

function modelRouteOptions(model: string | undefined) {
  if (!model || model.startsWith("modelpool/")) {
    return { exactModel: false } as const;
  }

  return { requestedModel: model, exactModel: true } as const;
}

function routeErrorToProviderError(error: unknown) {
  if (error instanceof RouteError) {
    return new NormalizedProviderError({
      providerId: "modelpool",
      code: "POLICY_ERROR",
      message: error.message,
      statusCode: 400,
      retryable: false,
      metadata: { route: error.explain },
      cause: error,
    });
  }

  return error;
}

function parsePrivacy(value: string | undefined): PrivacyClass | undefined {
  if (value === "public" || value === "private" || value === "sensitive" || value === "secret") {
    return value;
  }

  return undefined;
}

function json(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function helpText() {
  return [
    "model-pool commands:",
    "  init [--config path] [--force]",
    "  serve [--port number] [--config path]",
    "  run [--model id] [--prompt text] <prompt>",
    "  status",
    "  models",
    "  doctor",
    "  route explain [--model id] [--privacy public|private|sensitive|secret]",
    "  scan <file>",
  ].join("\n");
}
