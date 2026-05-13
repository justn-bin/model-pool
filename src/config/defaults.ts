import type { ModelPoolConfig } from "./schema.js";

export const defaultConfigPath = ".modelpool/config.yaml";
export const defaultLedgerPath = ".modelpool/ledger.sqlite";

export const defaultConfig: ModelPoolConfig = {
  ledgerPath: defaultLedgerPath,
  server: {
    port: 4545,
  },
  providers: {
    opencode: {
      enabled: false,
      models: [],
      experimental: false,
    },
    groq: {
      enabled: false,
      models: ["llama-3.3-70b-versatile"],
      experimental: false,
    },
    ollama: {
      enabled: true,
      baseUrl: "http://127.0.0.1:11434",
      models: ["llama3.2"],
      experimental: false,
    },
  },
  profiles: {
    default: {
      description: "Local-first default profile",
      providers: ["ollama"],
      model: "llama3.2",
      fallbackModels: [],
    },
  },
  routing: {
    defaultProfile: "default",
    maxAttempts: 3,
  },
  privacy: {
    sensitivity: "private",
    allowLogging: false,
  },
  modelRegistry: [
    {
      id: "llama3.2",
      provider: "ollama",
      capabilities: ["chat"],
      experimental: false,
    },
    {
      id: "llama-3.3-70b-versatile",
      provider: "groq",
      capabilities: ["chat"],
      experimental: false,
    },
  ],
};
