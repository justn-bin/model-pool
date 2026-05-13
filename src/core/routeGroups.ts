import type { AllowedProviderId, ModelPoolConfig } from "../config/index.js";

export const MODELPOOL_ROUTE_ALIASES = [
  "modelpool/free",
  "modelpool/fast",
  "modelpool/balanced",
  "modelpool/capable",
] as const;

export type ModelPoolRouteAlias = typeof MODELPOOL_ROUTE_ALIASES[number];
export type ModelPoolRouteGroup = ModelPoolRouteAlias extends `modelpool/${infer Group}` ? Group : never;

export interface VirtualRouteModel {
  readonly id: ModelPoolRouteAlias;
  readonly object: "model";
  readonly created: 0;
  readonly owned_by: "modelpool/router";
}

export interface ModelRouteOptions {
  readonly requestedModel?: string;
  readonly exactModel: boolean;
  readonly routeGroup?: ModelPoolRouteGroup;
}

const routeAliasSet = new Set<string>(MODELPOOL_ROUTE_ALIASES);

export function isModelPoolAlias(model: string | undefined): model is ModelPoolRouteAlias {
  return typeof model === "string" && routeAliasSet.has(model);
}

export function isModelPoolNamespace(model: string | undefined): boolean {
  return typeof model === "string" && model.startsWith("modelpool/");
}

export function parseRouteGroupAlias(model: string | undefined): ModelPoolRouteGroup | undefined {
  if (!isModelPoolAlias(model)) {
    return undefined;
  }

  return model.slice("modelpool/".length) as ModelPoolRouteGroup;
}

export function routeOptionsForModel(model: string | undefined): ModelRouteOptions {
  const routeGroup = parseRouteGroupAlias(model);
  if (!model || routeGroup) {
    return {
      exactModel: false,
      ...(routeGroup ? { routeGroup } : {}),
    };
  }

  if (isModelPoolNamespace(model)) {
    return { requestedModel: model, exactModel: true };
  }

  return { requestedModel: model, exactModel: true };
}

export function listVirtualRouteModels(config: ModelPoolConfig): readonly VirtualRouteModel[] {
  const hasEnabledProvider = (Object.keys(config.providers) as AllowedProviderId[]).some((providerId) => config.providers[providerId]?.enabled);
  if (!hasEnabledProvider) {
    return [];
  }

  return MODELPOOL_ROUTE_ALIASES.map((id) => ({
    id,
    object: "model" as const,
    created: 0 as const,
    owned_by: "modelpool/router" as const,
  }));
}
