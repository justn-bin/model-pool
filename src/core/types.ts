export type ProviderCapability =
  | "chat"
  | "streaming"
  | "json-mode"
  | "tool-calls"
  | "vision"
  | "embeddings";

export type ProviderStatus = "ready" | "degraded" | "unavailable";

export interface ProviderState {
  readonly status: ProviderStatus;
  readonly checkedAt: Date;
  readonly message?: string;
}

export interface UsageInfo {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly usageEstimated: boolean;
}

export interface ModelInfo {
  readonly id: string;
  readonly name?: string;
  readonly capabilities: readonly ProviderCapability[];
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type ChatMessageRole = "system" | "user" | "assistant" | "tool";

export interface NormalizedChatMessage {
  readonly role: ChatMessageRole;
  readonly content: string;
  readonly name?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedChatRequest {
  readonly model: string;
  readonly messages: readonly NormalizedChatMessage[];
  readonly stream?: boolean;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly stop?: readonly string[];
  readonly responseFormat?: "text" | "json";
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedChatResponse {
  readonly id: string;
  readonly model: string;
  readonly providerId: string;
  readonly message: NormalizedChatMessage;
  readonly finishReason: "stop" | "length" | "tool-call" | "content-filter" | "error" | "unknown";
  readonly usage: UsageInfo;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type NormalizedProviderErrorCode =
  | "MISSING_CREDENTIALS"
  | "AUTH_FAILED"
  | "RATE_LIMIT"
  | "QUOTA_EXCEEDED"
  | "MODEL_UNAVAILABLE"
  | "TIMEOUT"
  | "MALFORMED_RESPONSE"
  | "PROVIDER_UNAVAILABLE"
  | "POLICY_ERROR"
  | "CONFIG_ERROR"
  | "NOT_IMPLEMENTED"
  | "UNKNOWN";

export class NormalizedProviderError extends Error {
  public readonly name = "NormalizedProviderError";
  public readonly providerId: string;
  public readonly code: NormalizedProviderErrorCode;
  public readonly retryable: boolean;
  public readonly statusCode?: number;
  public readonly metadata?: Readonly<Record<string, unknown>>;
  public readonly cause?: unknown;

  public constructor(options: {
    readonly providerId: string;
    readonly code: NormalizedProviderErrorCode;
    readonly message: string;
    readonly retryable?: boolean;
    readonly statusCode?: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly cause?: unknown;
  }) {
    super(options.message);
    this.providerId = options.providerId;
    this.code = options.code;
    this.retryable = options.retryable ?? false;

    if (options.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }

    if (options.metadata !== undefined) {
      this.metadata = options.metadata;
    }

    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface RouteRequest {
  readonly request: NormalizedChatRequest;
  readonly requiredCapabilities?: readonly ProviderCapability[];
  readonly preferredModel?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly label: string;
  readonly capabilities: readonly ProviderCapability[];
  getState(): Promise<ProviderState>;
  listModels(): Promise<readonly ModelInfo[]>;
  chat(request: NormalizedChatRequest, options?: { readonly signal?: AbortSignal }): Promise<NormalizedChatResponse>;
}
