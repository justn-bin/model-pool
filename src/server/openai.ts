import type { ModelPoolConfig } from "../config/index.js";
import { NormalizedProviderError, listVirtualRouteModels } from "../core/index.js";
import type { ChatMessageRole, NormalizedChatRequest, NormalizedChatResponse } from "../core/index.js";
import { gatewayError } from "./errors.js";

export interface OpenAIChatRequestBody {
  readonly model?: unknown;
  readonly messages?: unknown;
  readonly stream?: unknown;
  readonly temperature?: unknown;
  readonly max_tokens?: unknown;
  readonly stop?: unknown;
  readonly response_format?: unknown;
  readonly metadata?: unknown;
}

export function toOpenAIModels(config: ModelPoolConfig) {
  return {
    object: "list",
    data: [
      ...listVirtualRouteModels(config),
      ...config.modelRegistry
        .filter((model) => config.providers[model.provider]?.enabled)
        .map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: `modelpool/${model.provider}`,
        })),
    ],
  };
}

export function parseOpenAIChatRequest(body: OpenAIChatRequestBody): NormalizedChatRequest {
  if (body.stream === true) {
    throw new NormalizedProviderError({
      providerId: "modelpool",
      code: "NOT_IMPLEMENTED",
      message: "Streaming chat completions are not supported in model-pool v0.1.",
      statusCode: 501,
      retryable: false,
    });
  }

  if (typeof body.model !== "string" || body.model.length === 0) {
    throw new NormalizedProviderError({
      providerId: "modelpool",
      code: "CONFIG_ERROR",
      message: "Chat completion request requires a non-empty model string.",
      statusCode: 400,
      retryable: false,
    });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new NormalizedProviderError({
      providerId: "modelpool",
      code: "CONFIG_ERROR",
      message: "Chat completion request requires at least one message.",
      statusCode: 400,
      retryable: false,
    });
  }

  const stop = parseStop(body.stop);
  const responseFormat = parseResponseFormat(body.response_format);

  return {
    model: body.model,
    messages: body.messages.map(parseMessage),
    stream: false,
    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body.max_tokens === "number" ? { maxOutputTokens: body.max_tokens } : {}),
    ...(stop ? { stop } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
  };
}

export function toOpenAIChatCompletion(response: NormalizedChatResponse) {
  return {
    id: response.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1_000),
    model: response.model,
    choices: [
      {
        index: 0,
        message: {
          role: response.message.role,
          content: response.message.content,
        },
        finish_reason: toOpenAIFinishReason(response.finishReason),
      },
    ],
    usage: {
      prompt_tokens: response.usage.inputTokens,
      completion_tokens: response.usage.outputTokens,
      total_tokens: response.usage.totalTokens,
    },
    modelpool: {
      provider: response.providerId,
      usage_estimated: response.usage.usageEstimated,
    },
  };
}

export function errorResponse(error: unknown) {
  if (error instanceof NormalizedProviderError) {
    return {
      status: error.statusCode ?? statusForErrorCode(error.code),
      body: gatewayError(error.code, error.message, error.providerId),
    };
  }

  const message = error instanceof Error ? error.message : "Gateway request failed";
  return {
    status: 500,
    body: gatewayError("UNKNOWN", message),
  };
}

function parseMessage(message: unknown) {
  if (!isRecord(message) || !isRole(message.role) || typeof message.content !== "string") {
    throw new NormalizedProviderError({
      providerId: "modelpool",
      code: "CONFIG_ERROR",
      message: "Each chat message requires a supported role and string content.",
      statusCode: 400,
      retryable: false,
    });
  }

  return {
    role: message.role,
    content: message.content,
    ...(typeof message.name === "string" ? { name: message.name } : {}),
  };
}

function parseStop(value: unknown): readonly string[] | undefined {
  if (typeof value === "string") {
    return [value];
  }

  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value;
  }

  return undefined;
}

function parseResponseFormat(value: unknown) {
  if (!isRecord(value)) {
    return undefined;
  }

  return value.type === "json_object" ? "json" as const : undefined;
}

function toOpenAIFinishReason(reason: NormalizedChatResponse["finishReason"]) {
  if (reason === "tool-call") {
    return "tool_calls";
  }

  if (reason === "content-filter") {
    return "content_filter";
  }

  return reason === "unknown" ? "stop" : reason;
}

function statusForErrorCode(code: NormalizedProviderError["code"]) {
  if (code === "NOT_IMPLEMENTED") {
    return 501;
  }

  if (code === "CONFIG_ERROR" || code === "POLICY_ERROR") {
    return 400;
  }

  if (code === "MISSING_CREDENTIALS" || code === "AUTH_FAILED") {
    return 401;
  }

  if (code === "RATE_LIMIT" || code === "QUOTA_EXCEEDED") {
    return 429;
  }

  return 502;
}

function isRole(value: unknown): value is ChatMessageRole {
  return value === "system" || value === "user" || value === "assistant" || value === "tool";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
