import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { defaultConfig, defaultConfigPath, loadConfig } from "../config/index.js";
import type { AllowedProviderId, ConfigCliOverrides, ModelPoolConfig } from "../config/index.js";
import { NormalizedProviderError, RouteError, eligibleScoredCandidates, listVirtualRouteModels, routeChat, routeOptionsForModel, scorePolicyCandidates, selectPolicyCandidates } from "../core/index.js";
import type { NormalizedChatRequest, PrivacyClass, ProviderAdapter, ScoredRouteCandidate } from "../core/index.js";
import { SQLiteLedgerStore } from "../ledger/index.js";
import type { RouteHealthRow, UsageSummary } from "../ledger/index.js";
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
    const ledger = await SQLiteLedgerStore.open({ path: loaded.config.ledgerPath, cwd, env });
    const health = ledger.getRouteHealth();
    const now = new Date();
    const probe = command === "doctor" ? await doctorProbe(parsed.flags.has("probe"), loaded.config) : undefined;
    const body = {
      ok: true,
      command,
      configPath: loaded.configPath,
      usedConfigFile: loaded.usedConfigFile,
      defaultProfile: loaded.config.routing.defaultProfile,
      providers: Object.fromEntries(Object.entries(loaded.config.providers).map(([providerId, provider]) => [providerId, { enabled: provider.enabled }])),
      routes: Object.fromEntries(listVirtualRouteModels(loaded.config).map((model) => [model.id, { available: true }])),
      health,
      cooldowns: activeCooldowns(health, now),
      probe,
    };
    await ledger.close();
    return { exitCode: 0, output: parsed.flags.has("pretty") ? prettyStatus(body) : json(body) };
  }

  if (command === "usage") {
    const ledger = await SQLiteLedgerStore.open({ path: loaded.config.ledgerPath, cwd, env });
    const body = ledger.getUsageSummary();
    await ledger.close();
    return { exitCode: 0, output: parsed.flags.has("pretty") ? prettyUsage(body) : json(body) };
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
    const routeOptions = routeOptionsForModel(model);
    const ledger = await SQLiteLedgerStore.open({ path: loaded.config.ledgerPath, cwd, env });
    try {
      const privacy = parsePrivacy(parsed.options.privacy) ?? loaded.config.privacy.sensitivity;
      const selection = selectPolicyCandidates({
        config: loaded.config,
        ...routeOptions,
        ...(routeOptions.routeGroup ? { profileBehavior: routeOptions.routeGroup } : {}),
        privacy,
        requiredCapabilities: ["chat"],
      });
      const candidates = scorePolicyCandidates(selection.candidates, {
        routeGroup: routeOptions.routeGroup ?? "free",
        routeHealth: ledger.getRouteHealth(),
        privacy: selection.privacy,
      });
      return { exitCode: 0, output: json({
        ...selection,
        candidates: toPolicyExplainCandidates(candidates),
        eligibleCandidates: toPolicyExplainCandidates(eligibleScoredCandidates(candidates)),
        blockedCandidates: toPolicyExplainCandidates(candidates.filter((candidate) => !candidate.eligible)),
      }) };
    } finally {
      await ledger.close();
    }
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
        ...routeOptionsForModel(model),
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

type DoctorProbeResult = {
  readonly provider: AllowedProviderId;
  readonly model: string;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode?: string;
  readonly message?: string;
};

type DoctorProbe = {
  readonly enabled: boolean;
  readonly defaultEnabled: false;
  readonly quotaNotice: string;
  readonly results: readonly DoctorProbeResult[];
};

const probePrompt = "Reply with exactly: ok";
const probeQuotaNotice = "Active probes are opt-in and can consume provider quota.";

async function doctorProbe(enabled: boolean, config: ModelPoolConfig): Promise<DoctorProbe> {
  if (!enabled) {
    return {
      enabled: false,
      defaultEnabled: false,
      quotaNotice: probeQuotaNotice,
      results: [],
    };
  }

  const providers = createConfiguredProviders(config);
  const results: DoctorProbeResult[] = [];

  for (const providerId of ["opencode", "groq", "ollama"] as const) {
    const providerConfig = config.providers[providerId];
    const provider = providers[providerId];
    const model = providerConfig?.models[0] ?? config.modelRegistry.find((entry) => entry.provider === providerId)?.id;
    if (!providerConfig?.enabled || !provider || !model) {
      continue;
    }

    results.push(await runProviderProbe(providerId, provider, model));
  }

  return {
    enabled: true,
    defaultEnabled: false,
    quotaNotice: probeQuotaNotice,
    results,
  };
}

async function runProviderProbe(providerId: AllowedProviderId, provider: ProviderAdapter, model: string): Promise<DoctorProbeResult> {
  const startedAt = Date.now();
  const request: NormalizedChatRequest = {
    model,
    messages: [{ role: "user", content: probePrompt }],
    stream: false,
    maxOutputTokens: 4,
  };

  try {
    const response = await provider.chat(request);
    return {
      provider: providerId,
      model,
      ok: response.message.content.trim().toLowerCase() === "ok" || response.message.content.length > 0,
      latencyMs: elapsedMs(startedAt),
    };
  } catch (error) {
    const normalized = error instanceof NormalizedProviderError
      ? error
      : new NormalizedProviderError({
        providerId,
        code: "UNKNOWN",
        message: error instanceof Error ? error.message : "Probe failed",
        retryable: false,
        cause: error,
      });
    return {
      provider: providerId,
      model,
      ok: false,
      latencyMs: elapsedMs(startedAt),
      errorCode: normalized.code,
      message: normalized.message,
    };
  }
}

function elapsedMs(startedAt: number) {
  return Math.max(0, Date.now() - startedAt);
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

function toPolicyExplainCandidates(candidates: readonly ScoredRouteCandidate[]) {
  return candidates.map((candidate) => ({
    providerId: candidate.providerId,
    ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
    eligible: candidate.eligible,
    blockReasons: candidate.reasons,
    reasons: candidate.reasons,
    score: candidate.score,
    sourceIndex: candidate.sourceIndex,
  }));
}

function prettyStatus(value: { readonly command: string; readonly routes: Readonly<Record<string, { readonly available: boolean }>>; readonly health: readonly RouteHealthRow[] }) {
  return [
    `ModelPool ${value.command}`,
    `Routes: ${Object.keys(value.routes).join(", ")}`,
    `Health rows: ${value.health.length}`,
  ].join("\n") + "\n";
}

function prettyUsage(value: UsageSummary) {
  return [
    `Requests: ${value.requestsTotal} in ${value.windowHours}h`,
    `Failures: ${value.failuresTotal}`,
    `Cooldowns: ${value.cooldownsTotal}`,
  ].join("\n") + "\n";
}

function activeCooldowns(rows: readonly RouteHealthRow[], now: Date) {
  return rows.filter((row) => {
    if (!row.cooldown_until) {
      return false;
    }

    const cooldownUntil = new Date(row.cooldown_until);
    return !Number.isNaN(cooldownUntil.getTime()) && cooldownUntil.getTime() > now.getTime();
  });
}

function helpText() {
  return [
    "model-pool commands:",
    "  init [--config path] [--force]",
    "  serve [--port number] [--config path]",
    "  run [--model id] [--prompt text] <prompt>",
    "  status",
    "  models",
    "  doctor [--json] [--pretty] [--probe]",
    "  usage [--json] [--pretty]",
    "  route explain [--model id] [--privacy public|private|sensitive|secret]",
    "  scan <file>",
  ].join("\n");
}
