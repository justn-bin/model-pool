import { z } from "zod";

export const allowedProviderIds = ["opencode", "groq", "ollama"] as const;

const providerIdSchema = z.enum(allowedProviderIds);

const providerCapabilitySchema = z.enum([
  "chat",
  "streaming",
  "json-mode",
  "tool-calls",
]);

const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  provider: providerIdSchema,
  capabilities: z.array(providerCapabilitySchema).default(["chat"]),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  experimental: z.boolean().default(false),
});

const providerSchema = z.object({
  enabled: z.boolean().default(false),
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).optional(),
  baseUrl: z.string().url().optional(),
  baseURL: z.string().url().optional(),
  models: z.array(z.string().min(1)).default([]),
  experimental: z.boolean().optional(),
});

const providersSchema = z.partialRecord(providerIdSchema, providerSchema).default({});

const profileSchema = z.object({
  description: z.string().min(1).optional(),
  providers: z.array(providerIdSchema).min(1),
  model: z.string().min(1).optional(),
  fallbackModels: z.array(z.string().min(1)).default([]),
});

export const rawConfigSchema = z.object({
  ledgerPath: z.string().min(1).default(".modelpool/ledger.sqlite"),
  server: z.object({
    port: z.number().int().positive().max(65_535).default(4545),
  }).default({ port: 4545 }),
  providers: providersSchema,
  profiles: z.record(z.string().min(1), profileSchema).default({}),
  routing: z.object({
    defaultProfile: z.string().min(1).default("default"),
    maxAttempts: z.number().int().positive().default(3),
  }).default({ defaultProfile: "default", maxAttempts: 3 }),
  privacy: z.object({
    sensitivity: z.enum(["public", "private", "sensitive", "secret"]).default("private"),
    allowLogging: z.boolean().default(false),
  }).default({ sensitivity: "private", allowLogging: false }),
  modelRegistry: z.array(modelSchema).default([]),
}).superRefine((config, context) => {
  if (!config.profiles[config.routing.defaultProfile]) {
    context.addIssue({
      code: "custom",
      path: ["routing", "defaultProfile"],
      message: `routing.defaultProfile must reference an existing profile: ${config.routing.defaultProfile}`,
    });
  }

  const enabledProviders = new Set(
    Object.entries(config.providers)
      .filter(([, provider]) => provider.enabled)
      .map(([providerId]) => providerId),
  );

  for (const [profileName, profile] of Object.entries(config.profiles)) {
    for (const providerId of profile.providers) {
      if (!enabledProviders.has(providerId)) {
        context.addIssue({
          code: "custom",
          path: ["profiles", profileName, "providers"],
          message: `profile ${profileName} references disabled provider: ${providerId}`,
        });
      }
    }
  }
});

export type AllowedProviderId = z.infer<typeof providerIdSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;
export type ProfileConfig = z.infer<typeof profileSchema>;
export type ModelRegistryEntry = z.infer<typeof modelSchema>;
export type ModelPoolConfig = z.infer<typeof rawConfigSchema>;
