import http from "node:http";
import { loadConfig } from "../config/index.js";
import type { ConfigCliOverrides, LoadedConfig, LoadConfigOptions } from "../config/index.js";
import { NormalizedProviderError, RouteError, eligibleScoredCandidates, listVirtualRouteModels, routeChat, routeOptionsForModel, scorePolicyCandidates, selectPolicyCandidates } from "../core/index.js";
import type { PrivacyClass, ScoredRouteCandidate } from "../core/index.js";
import { SQLiteLedgerStore } from "../ledger/index.js";
import { redactSecrets } from "../scanner/secretScanner.js";
import { gatewayError } from "./errors.js";
import { errorResponse, parseOpenAIChatRequest, toOpenAIChatCompletion, toOpenAIModels } from "./openai.js";
import { createConfiguredProviders } from "./providers.js";

export interface GatewayServerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cli?: ConfigCliOverrides;
}

export interface StartGatewayServerOptions extends GatewayServerOptions {
  readonly port?: number;
  readonly host?: string;
}

export async function createGatewayServer(options: GatewayServerOptions = {}) {
  const loaded = await loadConfig(toLoadConfigOptions(options));
  const providers = createConfiguredProviders(loaded.config);

  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const result = await handleGatewayRequest({ request, url, loaded, providers, gateway: options });
      sendJson(response, result.status, result.body);
    } catch (error) {
      const result = errorResponse(error);
      sendJson(response, result.status, result.body);
    }
  });
}

export async function startGatewayServer(options: StartGatewayServerOptions = {}) {
  const cli = {
    ...(options.cli ?? {}),
    ...(options.port !== undefined ? { server: { ...(options.cli?.server ?? {}), port: options.port } } : {}),
  } satisfies ConfigCliOverrides;
  const loaded = await loadConfig(toLoadConfigOptions({ ...options, cli }));
  const server = await createGatewayServer({ ...options, cli });
  const port = options.port ?? loaded.config.server.port;
  const host = options.host ?? "127.0.0.1";

  await new Promise<void>((resolve) => {
    server.listen(port, host, resolve);
  });

  return server;
}

type ProviderMap = ReturnType<typeof createConfiguredProviders>;

type GatewayResult = {
  readonly status: number;
  readonly body: unknown;
};

async function handleGatewayRequest(options: {
  readonly request: http.IncomingMessage;
  readonly url: URL;
  readonly loaded: LoadedConfig;
  readonly providers: ProviderMap;
  readonly gateway: GatewayServerOptions;
}): Promise<GatewayResult> {
  const { request, url, loaded, providers, gateway } = options;

  if (request.method === "GET" && url.pathname === "/v1/models") {
    return { status: 200, body: toOpenAIModels(loaded.config) };
  }

  if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
    const body = await readJson(request);
    const normalizedRequest = parseOpenAIChatRequest(body);
    const scanned = redactSecrets(normalizedRequest.messages.map((message) => message.content).join("\n"));
    const privacy: PrivacyClass | undefined = scanned.findings.length > 0 ? "secret" : undefined;
    const ledger = await SQLiteLedgerStore.open({
      path: loaded.config.ledgerPath,
      ...(gateway.cwd !== undefined ? { cwd: gateway.cwd } : {}),
      ...(gateway.env !== undefined ? { env: gateway.env } : {}),
    });
    try {
      const result = await routeChat({
        config: loaded.config,
        providers,
        request: normalizedRequest,
        ledger,
        requiredCapabilities: ["chat"],
        ...routeOptionsForModel(normalizedRequest.model),
        ...(privacy ? { privacy } : {}),
      });

      return {
        status: 200,
        body: {
          ...toOpenAIChatCompletion(result.response),
          modelpool: {
            ...toOpenAIChatCompletion(result.response).modelpool,
            route: result.explain,
          },
        },
      };
    } catch (error) {
      if (error instanceof RouteError) {
        throw new NormalizedProviderError({
          providerId: "modelpool",
          code: "POLICY_ERROR",
          message: error.message,
          statusCode: 400,
          retryable: false,
          metadata: { route: error.explain },
          cause: error,
        });
      }

      throw error;
    } finally {
      await ledger.close();
    }
  }

  if (request.method === "GET" && url.pathname === "/v1/modelpool/status") {
    const ledger = await SQLiteLedgerStore.open({
      path: loaded.config.ledgerPath,
      ...(gateway.cwd !== undefined ? { cwd: gateway.cwd } : {}),
      ...(gateway.env !== undefined ? { env: gateway.env } : {}),
    });
    const providerStatuses = await Promise.all(Object.entries(providers).map(async ([providerId, provider]) => ({
      providerId,
      ...(provider ? await provider.getState() : { status: "unavailable" as const, checkedAt: new Date(), message: "Provider is not registered" }),
    })));
    const health = ledger.getRouteHealth();
    await ledger.close();

    return {
      status: 200,
      body: {
        status: "ok",
        configPath: loaded.configPath,
        usedConfigFile: loaded.usedConfigFile,
        defaultProfile: loaded.config.routing.defaultProfile,
        providers: providerStatuses.map((provider) => ({
          ...provider,
          checkedAt: provider.checkedAt.toISOString(),
        })),
        routes: Object.fromEntries(listVirtualRouteModels(loaded.config).map((model) => [model.id, { available: true }])),
        health,
        cooldowns: activeCooldowns(health, new Date()),
      },
    };
  }

  if (request.method === "POST" && url.pathname === "/v1/modelpool/route/explain") {
    const body = await readJson(request);
    const model = readString(body, "model") ?? loaded.config.profiles[loaded.config.routing.defaultProfile]?.model;
    const privacy = readPrivacy(body) ?? loaded.config.privacy.sensitivity;
    const routeOptions = routeOptionsForModel(model);
    const ledger = await SQLiteLedgerStore.open({
      path: loaded.config.ledgerPath,
      ...(gateway.cwd !== undefined ? { cwd: gateway.cwd } : {}),
      ...(gateway.env !== undefined ? { env: gateway.env } : {}),
    });
    try {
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

      return { status: 200, body: {
        ...selection,
        candidates: toPolicyExplainCandidates(candidates),
        eligibleCandidates: toPolicyExplainCandidates(eligibleScoredCandidates(candidates)),
        blockedCandidates: toPolicyExplainCandidates(candidates.filter((candidate) => !candidate.eligible)),
      } };
    } finally {
      await ledger.close();
    }
  }

  if (request.method === "POST" && url.pathname === "/v1/modelpool/policy/check") {
    const body = await readJson(request);
    const scanned = scanPolicyContent(body);
    const requestedPrivacy = readPrivacy(body) ?? loaded.config.privacy.sensitivity;
    const privacy: PrivacyClass = scanned.findings.length > 0 ? "secret" : requestedPrivacy;
    const model = readString(body, "model") ?? loaded.config.profiles[loaded.config.routing.defaultProfile]?.model;
    const routeOptions = routeOptionsForModel(model);
    const selection = selectPolicyCandidates({
      config: loaded.config,
      ...routeOptions,
      ...(routeOptions.routeGroup ? { profileBehavior: routeOptions.routeGroup } : {}),
      privacy,
      requiredCapabilities: ["chat"],
    });

    return {
      status: 200,
      body: {
        allowed: selection.eligibleCandidates.length > 0,
        privacy: selection.privacy,
        findings: scanned.findings,
        redacted: scanned.redacted,
        candidates: selection.candidates,
      },
    };
  }

  return {
    status: 501,
    body: gatewayError("NOT_IMPLEMENTED", `Endpoint ${request.method ?? "GET"} ${url.pathname} is not implemented in model-pool v0.1.`),
  };
}

async function readJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch (error) {
    throw new NormalizedProviderError({
      providerId: "modelpool",
      code: "MALFORMED_RESPONSE",
      message: "Request body must be valid JSON.",
      statusCode: 400,
      retryable: false,
      cause: error,
    });
  }

  throw new NormalizedProviderError({
    providerId: "modelpool",
    code: "CONFIG_ERROR",
    message: "Request JSON body must be an object.",
    statusCode: 400,
    retryable: false,
  });
}

function sendJson(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function toLoadConfigOptions(options: GatewayServerOptions): LoadConfigOptions {
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
  };
}

function readString(body: Record<string, unknown>, key: string) {
  const value = body[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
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

function readPrivacy(body: Record<string, unknown>): PrivacyClass | undefined {
  const value = body.privacy;
  if (value === "public" || value === "private" || value === "sensitive" || value === "secret") {
    return value;
  }

  return undefined;
}

function scanPolicyContent(body: Record<string, unknown>) {
  const content = policyContent(body).join("\n");
  return redactSecrets(content);
}

function activeCooldowns(rows: readonly { readonly cooldown_until: string | null }[], now: Date) {
  return rows.filter((row) => {
    if (!row.cooldown_until) {
      return false;
    }

    const cooldownUntil = new Date(row.cooldown_until);
    return !Number.isNaN(cooldownUntil.getTime()) && cooldownUntil.getTime() > now.getTime();
  });
}

function policyContent(body: Record<string, unknown>): readonly string[] {
  const values: string[] = [];
  const content = readString(body, "content");
  const prompt = readString(body, "prompt");

  if (content) {
    values.push(content);
  }

  if (prompt) {
    values.push(prompt);
  }

  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (isRecord(message) && typeof message.content === "string") {
        values.push(message.content);
      }
    }
  }

  return values;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
