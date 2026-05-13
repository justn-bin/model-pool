import type {
  ModelInfo,
  NormalizedChatMessage,
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderAdapter,
  ProviderCapability,
} from "../core/types.js";
import { createProviderError, normalizeProviderError } from "./base.js";

export interface OllamaProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly modelCapabilities?: Readonly<Record<string, readonly ProviderCapability[]>>;
  readonly modelMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

type OllamaTagsResponse = {
  readonly models?: readonly OllamaTagModel[];
};

type OllamaTagModel = {
  readonly name?: unknown;
  readonly model?: unknown;
  readonly modified_at?: unknown;
  readonly size?: unknown;
  readonly digest?: unknown;
  readonly details?: unknown;
};

type OllamaChatResponse = {
  readonly model?: unknown;
  readonly message?: {
    readonly role?: unknown;
    readonly content?: unknown;
  };
  readonly done?: unknown;
  readonly done_reason?: unknown;
  readonly prompt_eval_count?: unknown;
  readonly eval_count?: unknown;
  readonly total_duration?: unknown;
  readonly load_duration?: unknown;
};

const defaultBaseUrl = "http://localhost:11434/api";
const defaultTimeoutMs = 30_000;
const defaultCapabilities: readonly ProviderCapability[] = ["chat"];

export class OllamaProvider implements ProviderAdapter {
  public readonly id: string;
  public readonly label: string;
  public readonly capabilities: readonly ProviderCapability[];
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly modelCapabilities: Readonly<Record<string, readonly ProviderCapability[]>>;
  private readonly modelMetadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>;

  public constructor(options: OllamaProviderOptions = {}) {
    this.id = options.id ?? "ollama";
    this.label = options.label ?? "Ollama";
    this.capabilities = ["chat"];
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
      const response = await this.fetchJson<OllamaTagsResponse>("/tags", { method: "GET" });

      if (!Array.isArray(response.models)) {
        throw createMalformedResponseError(this.id, "Ollama tags response did not include a models array");
      }

      return response.models.map((model) => this.toModelInfo(model));
    } catch (error) {
      throw this.normalizeOllamaError(error);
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

      const response = await this.fetchJson<OllamaChatResponse>("/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toOllamaChatBody(request)),
        ...(options.signal ? { signal: options.signal } : {}),
      }, request.model);

      if (!response.message || typeof response.message.content !== "string") {
        throw createMalformedResponseError(this.id, "Ollama chat response did not include assistant message content");
      }

      return {
        id: createResponseId(response),
        model: typeof response.model === "string" ? response.model : request.model,
        providerId: this.id,
        message: {
          role: normalizeAssistantRole(response.message.role),
          content: response.message.content,
        },
        finishReason: normalizeFinishReason(response.done_reason),
        usage: createUsage(request.messages, response.message.content, response),
        metadata: {
          local: true,
          private: true,
          done: response.done === true,
          ...(typeof response.total_duration === "number" ? { totalDuration: response.total_duration } : {}),
          ...(typeof response.load_duration === "number" ? { loadDuration: response.load_duration } : {}),
        },
      };
    } catch (error) {
      throw this.normalizeOllamaError(error);
    }
  }

  private async fetchJson<T>(path: string, init: RequestInit, modelForHint?: string): Promise<T> {
    const response = await this.fetchWithTimeout(path, init);

    if (!response.ok) {
      throw this.createHttpError(response, modelForHint);
    }

    try {
      return await response.json() as T;
    } catch (error) {
      throw createMalformedResponseError(this.id, "Ollama returned malformed JSON", error);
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

  private createHttpError(response: Response, modelForHint?: string) {
    if (response.status === 404 && modelForHint) {
      return createProviderError({
        providerId: this.id,
        code: "MODEL_UNAVAILABLE",
        statusCode: 404,
        message: `Ollama model is unavailable: ${modelForHint}. Run \`ollama pull ${modelForHint}\` and retry.`,
      });
    }

    return createProviderError({
      providerId: this.id,
      code: response.status === 404 ? "PROVIDER_UNAVAILABLE" : "UNKNOWN",
      statusCode: response.status,
      message: `Ollama request failed with HTTP ${response.status}`,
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
        message: "Ollama daemon is unavailable at the configured local endpoint",
        cause: error,
      });
    }

    return normalized;
  }

  private normalizeOllamaError(error: unknown) {
    if (isConnectionFailure(error)) {
      return createProviderError({
        providerId: this.id,
        code: "PROVIDER_UNAVAILABLE",
        message: "Ollama daemon is unavailable at the configured local endpoint",
        cause: error,
      });
    }

    return normalizeProviderError(this.id, error);
  }

  private toModelInfo(model: OllamaTagModel): ModelInfo {
    const id = typeof model.model === "string" ? model.model : model.name;

    if (typeof id !== "string" || id.length === 0) {
      throw createMalformedResponseError(this.id, "Ollama tags response included a model without a string name");
    }

    const metadata = {
      local: true,
      private: true,
      source: "ollama-tags",
      ...(typeof model.modified_at === "string" ? { modifiedAt: model.modified_at } : {}),
      ...(typeof model.size === "number" ? { size: model.size } : {}),
      ...(typeof model.digest === "string" ? { digest: model.digest } : {}),
      ...(isRecord(model.details) ? { details: model.details } : {}),
      ...(this.modelMetadata[id] ?? {}),
    };

    return {
      id,
      name: typeof model.name === "string" ? model.name : id,
      capabilities: this.modelCapabilities[id] ?? defaultCapabilities,
      metadata,
    };
  }
}

export function createOllamaProvider(options: OllamaProviderOptions = {}) {
  return new OllamaProvider(options);
}

function normalizeBaseUrl(baseUrl: string) {
  const trimmed = baseUrl.replace(/\/+$/, "");

  return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
}

function toOllamaChatBody(request: NormalizedChatRequest) {
  return {
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.name ? { name: message.name } : {}),
    })),
    stream: false,
    ...(request.responseFormat === "json" ? { format: "json" } : {}),
    ...(hasOptions(request) ? { options: createOptions(request) } : {}),
  };
}

function hasOptions(request: NormalizedChatRequest) {
  return request.temperature !== undefined || request.maxOutputTokens !== undefined || request.stop !== undefined;
}

function createOptions(request: NormalizedChatRequest) {
  return {
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxOutputTokens !== undefined ? { num_predict: request.maxOutputTokens } : {}),
    ...(request.stop !== undefined ? { stop: request.stop } : {}),
  };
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

  return "unknown";
}

function createUsage(
  messages: readonly NormalizedChatMessage[],
  output: string,
  response: OllamaChatResponse,
) {
  if (typeof response.prompt_eval_count === "number" && typeof response.eval_count === "number") {
    return {
      inputTokens: response.prompt_eval_count,
      outputTokens: response.eval_count,
      totalTokens: response.prompt_eval_count + response.eval_count,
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

function createResponseId(response: OllamaChatResponse) {
  const duration = typeof response.total_duration === "number" ? response.total_duration : Date.now();

  return `ollama-${duration}`;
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
