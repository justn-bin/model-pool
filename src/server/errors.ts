import type { NormalizedProviderErrorCode } from "../core/index.js";

export interface GatewayErrorBody {
  readonly error: {
    readonly code: NormalizedProviderErrorCode;
    readonly message: string;
    readonly type: "modelpool_error";
    readonly provider: string;
  };
}

export function gatewayError(
  code: NormalizedProviderErrorCode,
  message: string,
  provider = "modelpool",
): GatewayErrorBody {
  return {
    error: {
      code,
      message,
      type: "modelpool_error",
      provider,
    },
  };
}
