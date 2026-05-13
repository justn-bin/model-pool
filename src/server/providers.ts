import type { AllowedProviderId, ModelPoolConfig, ModelRegistryEntry, ProviderConfig } from "../config/index.js";
import type { ModelInfo, ProviderAdapter, ProviderCapability } from "../core/index.js";
import { FakeProvider } from "../providers/fake.js";
import { createGroqProvider } from "../providers/groq.js";
import { createOllamaProvider } from "../providers/ollama.js";
import { createOpenCodeProvider } from "../providers/opencode.js";

export type ProviderMap = Partial<Record<AllowedProviderId, ProviderAdapter>>;

export function createConfiguredProviders(config: ModelPoolConfig): ProviderMap {
  const providers: ProviderMap = {};

  for (const providerId of ["opencode", "groq", "ollama"] as const) {
    const providerConfig = config.providers[providerId];
    if (!providerConfig?.enabled) {
      continue;
    }

    providers[providerId] = createConfiguredProvider(providerId, providerConfig, config);
  }

  return providers;
}

export function configuredModelInfos(config: ModelPoolConfig): readonly ModelInfo[] {
  return config.modelRegistry
    .filter((model) => config.providers[model.provider]?.enabled)
    .map((model) => modelRegistryEntryToModelInfo(model));
}

function createConfiguredProvider(
  providerId: AllowedProviderId,
  providerConfig: ProviderConfig,
  config: ModelPoolConfig,
): ProviderAdapter {
  if (isMockProviderConfig(providerConfig)) {
    return new FakeProvider({
      id: providerId,
      label: `Mock ${providerId}`,
      models: config.modelRegistry
        .filter((model) => model.provider === providerId)
        .map((model) => modelRegistryEntryToModelInfo(model)),
      capabilities: capabilitiesForProvider(providerId, config.modelRegistry),
      responseText: "mock response from model-pool",
    });
  }

  if (providerId === "groq") {
    const baseUrl = providerConfig.baseUrl ?? providerConfig.baseURL;
    const apiKey = providerConfig.apiKey;
    return createGroqProvider({
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      modelCapabilities: modelCapabilitiesForProvider(providerId, config.modelRegistry),
    });
  }

  if (providerId === "opencode") {
    const baseUrl = providerConfig.baseUrl;
    const baseURL = providerConfig.baseURL;
    const apiKeyEnv = providerConfig.apiKeyEnv;
    const apiKey = providerConfig.apiKey;
    return createOpenCodeProvider({
      enabled: providerConfig.enabled,
      ...(providerConfig.experimental !== undefined ? { experimental: providerConfig.experimental } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(baseURL ? { baseURL } : {}),
      models: providerConfig.models,
      env: apiKey ? { [apiKeyEnv ?? "OPENCODE_API_KEY"]: apiKey } : process.env,
      modelRegistry: config.modelRegistry.map((entry) => ({
        id: entry.id,
        ...(entry.name ? { name: entry.name } : {}),
        provider: entry.provider,
        capabilities: entry.capabilities,
        ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.maxOutputTokens ? { maxOutputTokens: entry.maxOutputTokens } : {}),
        experimental: entry.experimental,
      })),
      modelCapabilities: modelCapabilitiesForProvider(providerId, config.modelRegistry),
    });
  }

  const baseUrl = providerConfig.baseUrl ?? providerConfig.baseURL;
  return createOllamaProvider({
    ...(baseUrl ? { baseUrl } : {}),
    modelCapabilities: modelCapabilitiesForProvider(providerId, config.modelRegistry),
  });
}

function isMockProviderConfig(providerConfig: ProviderConfig) {
  const baseUrl = providerConfig.baseUrl ?? providerConfig.baseURL;
  return baseUrl === "http://modelpool.mock" || baseUrl === "https://modelpool.mock";
}

function modelRegistryEntryToModelInfo(model: ModelRegistryEntry): ModelInfo {
  return {
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    capabilities: model.capabilities,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
    metadata: {
      provider: model.provider,
      experimental: model.experimental,
    },
  };
}

function modelCapabilitiesForProvider(
  providerId: AllowedProviderId,
  registry: readonly ModelRegistryEntry[],
): Readonly<Record<string, readonly ProviderCapability[]>> {
  return Object.fromEntries(
    registry
      .filter((model) => model.provider === providerId)
      .map((model) => [model.id, model.capabilities]),
  );
}

function capabilitiesForProvider(
  providerId: AllowedProviderId,
  registry: readonly ModelRegistryEntry[],
): readonly ProviderCapability[] {
  const capabilities = new Set<ProviderCapability>();
  for (const model of registry) {
    if (model.provider === providerId) {
      for (const capability of model.capabilities) {
        capabilities.add(capability);
      }
    }
  }

  return capabilities.size > 0 ? Array.from(capabilities) : ["chat"];
}
