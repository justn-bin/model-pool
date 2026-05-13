import type {
  ModelInfo,
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderAdapter,
  ProviderCapability,
  ProviderState,
} from "../core/types.js";
import { createProviderError, normalizeProviderError } from "./base.js";
import { OpenAICompatibleClient } from "./openai-compatible.js";
import type { FetchLike } from "./openai-compatible.js";

export interface OpenCodeProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly enabled?: boolean;
  readonly experimental?: boolean;
  readonly apiKeyEnv?: string;
  readonly baseURL?: string;
  readonly baseUrl?: string;
  readonly models?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly modelRegistry?: readonly OpenCodeModelRegistryEntry[];
  readonly modelCapabilities?: Readonly<Record<string, readonly ProviderCapability[]>>;
  readonly modelMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly fetchRemoteModels?: boolean;
}

export interface OpenCodeModelRegistryEntry {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly capabilities?: readonly ProviderCapability[];
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly experimental?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const defaultCapabilities: readonly ProviderCapability[] = ["chat"];
const defaultTimeoutMs = 30_000;
const defaultApiKeyEnv = "OPENCODE_API_KEY";

export class OpenCodeProvider implements ProviderAdapter {
  public readonly id: string;
  public readonly label: string;
  public readonly capabilities: readonly ProviderCapability[];
  private readonly enabled: boolean;
  private readonly experimental: boolean;
  private readonly apiKeyEnv: string;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly configuredModelIds: readonly string[];
  private readonly configuredModels: readonly ModelInfo[];
  private readonly fetchRemoteModels: boolean;
  private readonly modelCapabilities: Readonly<Record<string, readonly ProviderCapability[]>>;
  private readonly modelMetadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>;

  public constructor(options: OpenCodeProviderOptions = {}) {
    this.id = options.id ?? "opencode";
    this.label = options.label ?? "OpenCode";
    this.capabilities = defaultCapabilities;
    this.enabled = options.enabled ?? false;
    this.experimental = options.experimental ?? false;
    this.apiKeyEnv = options.apiKeyEnv ?? defaultApiKeyEnv;
    this.apiKey = (options.env ?? process.env)[this.apiKeyEnv];
    this.baseUrl = options.baseURL ?? options.baseUrl;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.fetchRemoteModels = options.fetchRemoteModels ?? false;
    this.modelCapabilities = options.modelCapabilities ?? {};
    this.modelMetadata = options.modelMetadata ?? {};
    this.configuredModelIds = dedupe(options.models ?? []);
    this.configuredModels = this.createConfiguredModels(options.modelRegistry ?? []);
  }

  public async getState(): Promise<ProviderState> {
    try {
      this.assertUsableConfig();
      return {
        status: "ready",
        checkedAt: new Date(),
      };
    } catch (error) {
      const normalized = normalizeProviderError(this.id, error);

      return {
        status: normalized.code === "PROVIDER_UNAVAILABLE" || normalized.code === "TIMEOUT"
          ? "unavailable"
          : "degraded",
        checkedAt: new Date(),
        message: normalized.message,
      };
    }
  }

  public async listModels(): Promise<readonly ModelInfo[]> {
    try {
      this.assertUsableConfig();

      if (!this.fetchRemoteModels) {
        return this.configuredModels;
      }

      const remoteModels = await this.createClient().listModels();
      const configuredModelIds = new Set(this.configuredModelIds);

      return remoteModels.filter((model) => configuredModelIds.has(model.id));
    } catch (error) {
      throw normalizeProviderError(this.id, error);
    }
  }

  public async chat(
    request: NormalizedChatRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<NormalizedChatResponse> {
    try {
      this.assertUsableConfig();
      this.assertConfiguredModel(request.model);
      return await this.createClient().chat(request, options);
    } catch (error) {
      throw normalizeProviderError(this.id, error);
    }
  }

  private createClient() {
    this.assertUsableConfig();

    return new OpenAICompatibleClient({
      providerId: this.id,
      label: this.label,
      baseUrl: this.baseUrl ?? "",
      apiKey: this.apiKey ?? "",
      fetch: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      source: "opencode-openai-compatible-subset",
      defaultCapabilities,
      modelCapabilities: this.modelCapabilities,
      modelMetadata: this.modelMetadata,
    });
  }

  private assertUsableConfig() {
    if (!this.enabled) {
      throw createProviderError({
        providerId: this.id,
        code: "CONFIG_ERROR",
        message: "OpenCode provider is disabled. Set enabled: true before use.",
        retryable: false,
      });
    }

    if (!this.experimental) {
      throw createProviderError({
        providerId: this.id,
        code: "CONFIG_ERROR",
        message: "OpenCode provider is experimental in v0.1. Set experimental: true before use.",
        retryable: false,
      });
    }

    if (!this.baseUrl) {
      throw createProviderError({
        providerId: this.id,
        code: "CONFIG_ERROR",
        message: "OpenCode baseURL is required before use.",
        retryable: false,
      });
    }

    if (this.configuredModels.length === 0) {
      throw createProviderError({
        providerId: this.id,
        code: "CONFIG_ERROR",
        message: "OpenCode requires at least one configured model registry entry before use.",
        retryable: false,
      });
    }

    if (!this.apiKey) {
      throw createProviderError({
        providerId: this.id,
        code: "MISSING_CREDENTIALS",
        message: `OpenCode API key is required. Set ${this.apiKeyEnv} or configure apiKeyEnv before use.`,
        retryable: false,
      });
    }
  }

  private assertConfiguredModel(modelId: string) {
    if (!this.configuredModelIds.includes(modelId)) {
      throw createProviderError({
        providerId: this.id,
        code: "MODEL_UNAVAILABLE",
        message: `OpenCode model is not configured: ${modelId}`,
        retryable: false,
      });
    }
  }

  private createConfiguredModels(modelRegistry: readonly OpenCodeModelRegistryEntry[]) {
    if (this.configuredModelIds.length === 0) {
      return [];
    }

    const configuredIds = new Set(this.configuredModelIds);

    return modelRegistry
      .filter((entry) => configuredIds.has(entry.id))
      .map((entry): ModelInfo => {
        const metadata = {
          remote: true,
          experimental: true,
          source: "opencode-configured-registry",
          ...(entry.metadata ?? {}),
          ...(this.modelMetadata[entry.id] ?? {}),
        };

        return {
          id: entry.id,
          ...(entry.name !== undefined ? { name: entry.name } : {}),
          capabilities: this.modelCapabilities[entry.id] ?? entry.capabilities ?? defaultCapabilities,
          ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
          ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
          metadata,
        };
      });
  }
}

export function createOpenCodeProvider(options: OpenCodeProviderOptions = {}) {
  return new OpenCodeProvider(options);
}

function dedupe(values: readonly string[]) {
  return Array.from(new Set(values));
}
