import type {
  ModelInfo,
  NormalizedChatMessage,
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderCapability,
} from "../core/types.js";
import { createProviderError, normalizeProviderError } from "./base.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface OpenAICompatibleClientOptions {
  readonly providerId: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch: FetchLike;
  readonly timeoutMs: number;
  readonly source: string;
  readonly defaultCapabilities: readonly ProviderCapability[];
  readonly modelCapabilities?: Readonly<Record<string, readonly ProviderCapability[]>>;
  readonly modelMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

type OpenAICompatibleModelsResponse = {
  readonly data?: readonly OpenAICompatibleModel[];
};

type OpenAICompatibleModel = {
  readonly id?: unknown;
  readonly owned_by?: unknown;
  readonly created?: unknown;
  readonly context_window?: unknown;
  readonly max_completion_tokens?: unknown;
};

type OpenAICompatibleChatResponse = {
  readonly id?: unknown;
  readonly model?: unknown;
  readonly choices?: readonly OpenAICompatibleChatChoice[];
  readonly usage?: {
    readonly prompt_tokens?: unknown;
    readonly completion_tokens?: unknown;
    readonly total_tokens?: unknown;
  };
  readonly system_fingerprint?: unknown;
};

type OpenAICompatibleChatChoice = {
  readonly message?: {
    readonly role?: unknown;
    readonly content?: unknown;
  };
  readonly finish_reason?: unknown;
};

export class OpenAICompatibleClient {
  private readonly providerId: string;
  private readonly label: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly source: string;
  private readonly defaultCapabilities: readonly ProviderCapability[];
  private readonly modelCapabilities: Readonly<Record<string, readonly ProviderCapability[]>>;
  private readonly modelMetadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>;

  public constructor(options: OpenAICompatibleClientOptions) {
    this.providerId = options.providerId;
    this.label = options.label;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch;
    this.timeoutMs = options.timeoutMs;
    this.source = options.source;
    this.defaultCapabilities = options.defaultCapabilities;
    this.modelCapabilities = options.modelCapabilities ?? {};
    this.modelMetadata = options.modelMetadata ?? {};
  }

  public async listModels(): Promise<readonly ModelInfo[]> {
    const response = await this.fetchJson<OpenAICompatibleModelsResponse>("/models", {
      method: "GET",
      headers: this.createHeaders(),
    });

    if (!Array.isArray(response.data)) {
      throw createMalformedResponseError(
        this.providerId,
        `${this.label} models response did not include a data array`,
      );
    }

    return response.data.map((model) => this.toModelInfo(model));
  }

  public async chat(
    request: NormalizedChatRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<NormalizedChatResponse> {
    if (options.signal?.aborted) {
      throw normalizeProviderError(this.providerId, new DOMException("Request aborted", "AbortError"));
    }

    const response = await this.fetchJson<OpenAICompatibleChatResponse>("/chat/completions", {
      method: "POST",
      headers: this.createHeaders("application/json"),
      body: JSON.stringify(toOpenAICompatibleChatBody(request)),
      ...(options.signal ? { signal: options.signal } : {}),
    }, request.model);

    const choice = response.choices?.[0];
    const content = choice?.message?.content;

    if (!choice?.message || typeof content !== "string") {
      throw createMalformedResponseError(
        this.providerId,
        `${this.label} chat response did not include assistant message content`,
      );
    }

    return {
      id: typeof response.id === "string" ? response.id : createResponseId(this.providerId),
      model: typeof response.model === "string" ? response.model : request.model,
      providerId: this.providerId,
      message: {
        role: normalizeAssistantRole(choice.message.role),
        content,
      },
      finishReason: normalizeFinishReason(choice.finish_reason),
      usage: createUsage(request.messages, content, response),
      metadata: {
        remote: true,
        source: this.source,
        ...(typeof response.system_fingerprint === "string" ? { systemFingerprint: response.system_fingerprint } : {}),
      },
    };
  }

  private async fetchJson<T>(path: string, init: RequestInit, modelForHint?: string): Promise<T> {
    const response = await this.fetchWithTimeout(path, init);

    if (!response.ok) {
      throw await this.createHttpError(response, modelForHint);
    }

    try {
      return await response.json() as T;
    } catch (error) {
      throw createMalformedResponseError(this.providerId, `${this.label} returned malformed JSON`, error);
    }
  }

  private async fetchWithTimeout(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const upstreamSignal = init.signal;
    const abortFromUpstream = () => controller.abort();

    if (upstreamSignal?.aborted) {
      clearTimeout(timeout);
      throw normalizeProviderError(this.providerId, new DOMException("Request aborted", "AbortError"));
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
      authorization: `Bearer ${this.apiKey}`,
    };

    if (contentType) {
      headers["content-type"] = contentType;
    }

    return headers;
  }

  private async createHttpError(response: Response, modelForHint?: string) {
    const payload = await safeReadPayload(response);

    if (response.status === 401 || response.status === 403) {
      return createProviderError({
        providerId: this.providerId,
        code: "AUTH_FAILED",
        statusCode: response.status,
        message: `${this.label} authentication failed with HTTP ${response.status}`,
        retryable: false,
      });
    }

    if (response.status === 429) {
      const cooldown = parseRetryAfter(response.headers.get("retry-after"));
      const quotaExceeded = isQuotaPayload(payload);

      return createProviderError({
        providerId: this.providerId,
        code: quotaExceeded ? "QUOTA_EXCEEDED" : "RATE_LIMIT",
        statusCode: 429,
        message: quotaExceeded ? `${this.label} quota was exceeded` : `${this.label} rate limit was reached`,
        retryable: !quotaExceeded,
        ...(cooldown ? { metadata: cooldown } : {}),
      });
    }

    if (isQuotaPayload(payload) || response.status === 402) {
      return createProviderError({
        providerId: this.providerId,
        code: "QUOTA_EXCEEDED",
        statusCode: response.status,
        message: `${this.label} quota was exceeded`,
        retryable: false,
      });
    }

    if ((response.status === 400 || response.status === 404) && (modelForHint || isModelUnavailablePayload(payload))) {
      return createProviderError({
        providerId: this.providerId,
        code: "MODEL_UNAVAILABLE",
        statusCode: response.status,
        message: `${this.label} model is unavailable${modelForHint ? `: ${modelForHint}` : ""}`,
        retryable: false,
      });
    }

    return createProviderError({
      providerId: this.providerId,
      code: response.status >= 500 ? "PROVIDER_UNAVAILABLE" : "UNKNOWN",
      statusCode: response.status,
      message: `${this.label} request failed with HTTP ${response.status}`,
      retryable: response.status >= 500,
    });
  }

  private normalizeTransportError(error: unknown) {
    const normalized = normalizeProviderError(this.providerId, error);

    if (normalized.code === "TIMEOUT") {
      return normalized;
    }

    if (isConnectionFailure(error)) {
      return createProviderError({
        providerId: this.providerId,
        code: "PROVIDER_UNAVAILABLE",
        message: `${this.label} API is unavailable at the configured endpoint`,
        cause: error,
      });
    }

    return normalized;
  }

  private toModelInfo(model: OpenAICompatibleModel): ModelInfo {
    if (typeof model.id !== "string" || model.id.length === 0) {
      throw createMalformedResponseError(
        this.providerId,
        `${this.label} models response included a model without a string id`,
      );
    }

    const metadata = {
      remote: true,
      source: `${this.source}-models`,
      ...(typeof model.owned_by === "string" ? { ownedBy: model.owned_by } : {}),
      ...(typeof model.created === "number" ? { created: model.created } : {}),
      ...(this.modelMetadata[model.id] ?? {}),
    };

    return {
      id: model.id,
      name: model.id,
      capabilities: this.modelCapabilities[model.id] ?? this.defaultCapabilities,
      ...(typeof model.context_window === "number" ? { contextWindow: model.context_window } : {}),
      ...(typeof model.max_completion_tokens === "number" ? { maxOutputTokens: model.max_completion_tokens } : {}),
      metadata,
    };
  }
}

export function normalizeBaseUrl(baseUrl: string) {
  return baseUrl.replace(/\/+$/, "");
}

export function toOpenAICompatibleChatBody(request: NormalizedChatRequest) {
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

export function parseRetryAfter(value: string | null) {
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
  response: OpenAICompatibleChatResponse,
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

function createResponseId(providerId: string) {
  return `${providerId}-${Date.now()}`;
}

function createMalformedResponseError(providerId: string, message: string, cause?: unknown) {
  return createProviderError({
    providerId,
    code: "MALFORMED_RESPONSE",
    message,
    cause,
  });
}

async function safeReadPayload(response: Response) {
  try {
    return await response.clone().json() as unknown;
  } catch {
    try {
      return await response.clone().text();
    } catch {
      return undefined;
    }
  }
}

function isQuotaPayload(payload: unknown) {
  const haystack = payloadToSearchText(payload);
  return /\b(quota|insufficient_quota|billing|credits?|limit[_ -]?exceeded)\b/i.test(haystack);
}

function isModelUnavailablePayload(payload: unknown) {
  const haystack = payloadToSearchText(payload);
  return /\b(model|deployment)\b/i.test(haystack) && /\b(not found|not_found|unavailable|does not exist|missing)\b/i.test(haystack);
}

function payloadToSearchText(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }

  if (isRecord(payload)) {
    return Object.values(payload).map(payloadToSearchText).join(" ");
  }

  if (Array.isArray(payload)) {
    return payload.map(payloadToSearchText).join(" ");
  }

  return "";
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
