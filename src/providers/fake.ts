import type {
  ModelInfo,
  NormalizedChatRequest,
  NormalizedChatResponse,
  ProviderAdapter,
  ProviderCapability,
  ProviderState,
  UsageInfo,
} from "../core/types.js";
import { createProviderError, normalizeProviderError } from "./base.js";

export interface FakeProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly models?: readonly ModelInfo[];
  readonly capabilities?: readonly ProviderCapability[];
  readonly state?: ProviderState;
  readonly responseText?: string;
  readonly usage?: UsageInfo;
  readonly error?: unknown;
}

const defaultModel: ModelInfo = {
  id: "fake-chat",
  name: "Fake Chat",
  capabilities: ["chat"],
};

export class FakeProvider implements ProviderAdapter {
  public readonly id: string;
  public readonly label: string;
  public readonly capabilities: readonly ProviderCapability[];
  private readonly models: readonly ModelInfo[];
  private readonly state: ProviderState;
  private readonly responseText: string;
  private readonly usage: UsageInfo;
  private readonly error?: unknown;

  public constructor(options: FakeProviderOptions = {}) {
    this.id = options.id ?? "fake";
    this.label = options.label ?? "Fake Provider";
    this.models = options.models ?? [defaultModel];
    this.capabilities = options.capabilities ?? ["chat"];
    this.state = options.state ?? { status: "ready", checkedAt: new Date(0) };
    this.responseText = options.responseText ?? "fake response";
    this.usage = options.usage ?? {
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
      usageEstimated: false,
    };

    if (options.error !== undefined) {
      this.error = options.error;
    }
  }

  public async getState() {
    return this.state;
  }

  public async listModels() {
    return this.models;
  }

  public async chat(
    request: NormalizedChatRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<NormalizedChatResponse> {
    try {
      if (options.signal?.aborted) {
        throw new DOMException("Request aborted", "AbortError");
      }

      if (this.error !== undefined) {
        throw this.error;
      }

      return {
        id: "fake-response-1",
        model: request.model,
        providerId: this.id,
        message: {
          role: "assistant",
          content: this.responseText,
        },
        finishReason: "stop",
        usage: this.usage,
      };
    } catch (error) {
      throw normalizeProviderError(this.id, error);
    }
  }
}

export function createFakeProviderError(providerId = "fake") {
  return createProviderError({
    providerId,
    code: "PROVIDER_UNAVAILABLE",
    message: "Fake provider is unavailable",
  });
}
