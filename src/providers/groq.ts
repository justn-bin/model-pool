import type {
  ModelInfo,
  NormalizedChatMessage,
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderAdapter,
  ProviderCapability,
} from "../core/types.js";
import { createProviderError, normalizeProviderError } from "./base.js";

export interface GroqProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly modelCapabilities?: Readonly<Record<string, readonly ProviderCapability[]>>;
  readonly modelMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

type GroqModelsResponse = {
  readonly data?: readonly GroqModel[];
};

type GroqModel = {
  readonly id?: unknown;
  readonly owned_by?: unknown;
  readonly created?: unknown;
  readonly context_window?: unknown;
  readonly max_completion_tokens?: unknown;
};

type GroqChatResponse = {
  readonly id?: unknown;
  readonly model?: unknown;
  readonly choices?: readonly GroqChatChoice[];
  readonly usage?: {
    readonly prompt_tokens?: unknown;
    readonly completion_tokens?: unknown;
    readonly total_tokens?: unknown;
  };
  readonly system_fingerprint?: unknown;
};

type GroqChatChoice = {
  readonly message?: {
    readonly role?: unknown;
    readonly content?: unknown;
  };
  readonly finish_reason?: unknown;
};

const defaultBaseUrl = "https://api.groq.com/openai/v1";
const defaultTimeoutMs = 30_000;
const defaultCapabilities: readonly ProviderCapability[] = ["chat", "json-mode", "tool-calls"];

export class GroqProvider implements ProviderAdapter {
  public readonly id: string;
  public readonly label: string;
  public readonly capabilities: readonly ProviderCapability[];
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly modelCapabilities: Readonly<Record<string, readonly ProviderCapability[]>>;
  private readonly modelMetadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>;

  public constructor(options: GroqProviderOptions = {}) {
    this.id = options.id ?? "groq";
    this.label = options.label ?? "Groq";
    this.capabilities = defaultCapabilities;
    this.apiKey = options.apiKey ?? process.env.GROQ_API_KEY;
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? defaultBaseUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.modelCapabilities = options.modelCapabilities ?? {};
    this.modelMetadata = options.modelMetadata ?? {};
  }

  public async getState() {
    try {
      await this.listModels();

      return {
        status: "ready" as const,
        checkedAt: new Date(),
      };
    } catch (error) {
      const normalized = normalizeProviderError(this.id, error);

      return {
        status: normalized.code === "PROVIDER_UNAVAILABLE" || normalized.code === "TIMEOUT"
          ? "unavailable" as const
          : "degraded" as const,
        checkedAt: new Date(),
        message: normalized.message,
      };
    }
  }

  public async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const response = await this.fetchJson<GroqModelsResponse>("/models", {
        method: "GET",
        headers: this.createHeaders(),
      });

      if (!Array.isArray(response.data)) {
        throw createMalformedResponseError(this.id, "Groq models response did not include a data array");
      }

      return response.data.map((model) => this.toModelInfo(model));
    } catch (error) {
      throw this.normalizeGroqError(error);
    }
  }

  public async chat(
    request: NormalizedChatRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<NormalizedChatResponse> {
    try {
      if (options.signal?.aborted) {
        throw new DOMException("Request aborted", "AbortError");
      }

      const response = await this.fetchJson<GroqChatResponse>("/chat/completions", {
        method: "POST",
        headers: this.createHeaders("application/json"),
        body: JSON.stringify(toGroqChatBody(request)),
        ...(options.signal ? { signal: options.signal } : {}),
      }, request.model);

      const choice = response.choices?.[0];
      const content = choice?.message?.content;

      if (!choice?.message || typeof content !== "string") {
        throw createMalformedResponseError(this.id, "Groq chat response did not include assistant message content");
      }

      return {
        id: typeof response.id === "string" ? response.id : createResponseId(),
        model: typeof response.model === "string" ? response.model : request.model,
        providerId: this.id,
        message: {
          role: normalizeAssistantRole(choice.message.role),
          content,
        },
        finishReason: normalizeFinishReason(choice.finish_reason),
        usage: createUsage(request.messages, content, response),
        metadata: {
          remote: true,
          source: "groq-openai-compatible",
          ...(typeof response.system_fingerprint === "string" ? { systemFingerprint: response.system_fingerprint } : {}),
        },
      };
    } catch (error) {
      throw this.normalizeGroqError(error);
    }
  }

  private async fetchJson<T>(path: string, init: RequestInit, modelForHint?: string): Promise<T> {
    this.assertHasCredentials();
    const response = await this.fetchWithTimeout(path, init);

    if (!response.ok) {
      throw this.createHttpError(response, modelForHint);
    }

    try {
      return await response.json() as T;
    } catch (error) {
      throw createMalformedResponseError(this.id, "Groq returned malformed JSON", error);
    }
  }

  private async fetchWithTimeout(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const upstreamSignal = init.signal;
    const abortFromUpstream = () => controller.abort();

    if (upstreamSignal?.aborted) {
      clearTimeout(timeout);
      throw new DOMException("Request aborted", "AbortError");
    }

    upstreamSignal?.addEventListener("abort", abortFromUpstream, { once: true });

    try {
      return await this.fetchImpl(new URL(path.replace(/^\/+/, ""), `${this.baseUrl}/`), {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      throw this.normalizeTransportError(error);
    } finally {
      clearTimeout(timeout);
      upstreamSignal?.removeEventListener("abort", abortFromUpstream);
    }
  }

  private createHeaders(contentType?: string): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey ?? ""}`,
    };

    if (contentType) {
      headers["content-type"] = contentType;
    }

    return headers;
  }

  private assertHasCredentials() {
    if (!this.apiKey) {
      throw createProviderError({
        providerId: this.id,
        code: "MISSING_CREDENTIALS",
        message: "Groq API key is required. Set GROQ_API_KEY or pass apiKey when creating the provider.",
        retryable: false,
      });
    }
  }

  private createHttpError(response: Response, modelForHint?: string) {
    if (response.status === 401 || response.status === 403) {
      return createProviderError({
        providerId: this.id,
        code: "AUTH_FAILED",
        statusCode: response.status,
        message: `Groq authentication failed with HTTP ${response.status}`,
        retryable: false,
      });
    }

    if (response.status === 429) {
      const cooldown = parseRetryAfter(response.headers.get("retry-after"));

      return createProviderError({
        providerId: this.id,
        code: "RATE_LIMIT",
        statusCode: 429,
        message: "Groq rate limit was reached",
        ...(cooldown ? { metadata: cooldown } : {}),
      });
    }

    if ((response.status === 400 || response.status === 404) && modelForHint) {
      return createProviderError({
        providerId: this.id,
        code: "MODEL_UNAVAILABLE",
        statusCode: response.status,
        message: `Groq model is unavailable: ${modelForHint}`,
        retryable: false,
      });
    }

    return createProviderError({
      providerId: this.id,
      code: response.status >= 500 ? "PROVIDER_UNAVAILABLE" : "UNKNOWN",
      statusCode: response.status,
      message: `Groq request failed with HTTP ${response.status}`,
      retryable: response.status >= 500,
    });
  }

  private normalizeTransportError(error: unknown) {
    const normalized = normalizeProviderError(this.id, error);

    if (normalized.code === "TIMEOUT") {
      return normalized;
    }

    if (isConnectionFailure(error)) {
      return createProviderError({
        providerId: this.id,
        code: "PROVIDER_UNAVAILABLE",
        message: "Groq API is unavailable at the configured endpoint",
        cause: error,
      });
    }

    return normalized;
  }

  private normalizeGroqError(error: unknown) {
    if (isConnectionFailure(error)) {
      return createProviderError({
        providerId: this.id,
        code: "PROVIDER_UNAVAILABLE",
        message: "Groq API is unavailable at the configured endpoint",
        cause: error,
      });
    }

    return normalizeProviderError(this.id, error);
  }

  private toModelInfo(model: GroqModel): ModelInfo {
    if (typeof model.id !== "string" || model.id.length === 0) {
      throw createMalformedResponseError(this.id, "Groq models response included a model without a string id");
    }

    const metadata = {
      remote: true,
      source: "groq-models",
      ...(typeof model.owned_by === "string" ? { ownedBy: model.owned_by } : {}),
      ...(typeof model.created === "number" ? { created: model.created } : {}),
      ...(this.modelMetadata[model.id] ?? {}),
    };

    return {
      id: model.id,
      name: model.id,
      capabilities: this.modelCapabilities[model.id] ?? defaultCapabilities,
      ...(typeof model.context_window === "number" ? { contextWindow: model.context_window } : {}),
      ...(typeof model.max_completion_tokens === "number" ? { maxOutputTokens: model.max_completion_tokens } : {}),
      metadata,
    };
  }
}

export function createGroqProvider(options: GroqProviderOptions = {}) {
  return new GroqProvider(options);
}

function normalizeBaseUrl(baseUrl: string) {
  return baseUrl.replace(/\/+$/, "");
}

function toGroqChatBody(request: NormalizedChatRequest) {
  return {
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    stream: false,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {}),
    ...(request.stop !== undefined ? { stop: request.stop } : {}),
    ...(request.responseFormat === "json" ? { response_format: { type: "json_object" } } : {}),
  };
}

function parseRetryAfter(value: string | null) {
  const now = Date.now();
  const seconds = value ? Number(value) : Number.NaN;
  const cooldownMs = Number.isFinite(seconds)
    ? Math.max(0, Math.ceil(seconds * 1_000))
    : parseRetryAfterDate(value, now);

  if (cooldownMs === undefined) {
    return undefined;
  }

  return {
    cooldownMs,
    cooldownUntil: new Date(now + cooldownMs).toISOString(),
  };
}

function parseRetryAfterDate(value: string | null, now: number) {
  if (!value) {
    return undefined;
  }

  const timestamp = Date.parse(value);

  if (Number.isNaN(timestamp)) {
    return undefined;
  }

  return Math.max(0, timestamp - now);
}

function normalizeAssistantRole(role: unknown): NormalizedChatMessage["role"] {
  return role === "assistant" ? "assistant" : "assistant";
}

function normalizeFinishReason(reason: unknown): NormalizedChatResponse["finishReason"] {
  if (reason === "stop") {
    return "stop";
  }

  if (reason === "length") {
    return "length";
  }

  if (reason === "tool_calls") {
    return "tool-call";
  }

  if (reason === "content_filter") {
    return "content-filter";
  }

  return "unknown";
}

function createUsage(
  messages: readonly NormalizedChatMessage[],
  output: string,
  response: GroqChatResponse,
) {
  const promptTokens = response.usage?.prompt_tokens;
  const completionTokens = response.usage?.completion_tokens;
  const totalTokens = response.usage?.total_tokens;

  if (typeof promptTokens === "number" && typeof completionTokens === "number" && typeof totalTokens === "number") {
    return {
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      totalTokens,
      usageEstimated: false,
    };
  }

  const inputTokens = estimateTokens(messages.map((message) => message.content).join("\n"));
  const outputTokens = estimateTokens(output);

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    usageEstimated: true,
  };
}

function estimateTokens(text: string) {
  return Math.max(1, Math.ceil(text.length / 4));
}

function createResponseId() {
  return `groq-${Date.now()}`;
}

function createMalformedResponseError(providerId: string, message: string, cause?: unknown) {
  return createProviderError({
    providerId,
    code: "MALFORMED_RESPONSE",
    message,
    cause,
  });
}

function isConnectionFailure(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  const cause = "cause" in error ? error.cause : undefined;
  const causeCode = isRecord(cause) && typeof cause.code === "string" ? cause.code : undefined;

  return error instanceof TypeError
    || /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|fetch failed|connection refused)\b/i.test(error.message)
    || causeCode === "ECONNREFUSED"
    || causeCode === "ECONNRESET"
    || causeCode === "ENOTFOUND";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
