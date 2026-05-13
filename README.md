# ModelPool

Free-first model routing with transparent fallback, local model support, and respect for provider limits.

## Why ModelPool?
ModelPool is designed for AI agents and applications that need to maximize free/low-cost model usage, respect provider limits, and protect user privacy. It routes requests to local or remote models based on policy, provider health, and privacy requirements, always preferring free or local options when possible.

## Features
- Free-first routing: always tries free/low-cost providers first for eligible requests
- Transparent fallback: all fallback decisions are visible and explainable
- Local model support: privacy-sensitive or secret data is routed to local models (Ollama) by default
- Strict provider limit respect: no quota bypass, no hidden retries, no key/account rotation
- Configurable profiles and routing policies
- OpenAI-compatible gateway and CLI
- Experimental/configurable OpenCode Go/Zen support (v0.1)

## Quickstart
1. Install dependencies and build the local CLI:
   ```sh
   pnpm install
   pnpm build
   ```
2. Initialize config:
   ```sh
   pnpm modelpool init
   ```
3. Edit `.modelpool/config.yaml` to enable and configure your providers (Groq, Ollama, OpenCode Go/Zen).
4. Start the gateway server:
   ```sh
   pnpm modelpool serve --port 4545
   # or use the default port 4545
   ```
5. Use the OpenAI-compatible API:
   - `POST http://127.0.0.1:4545/v1/chat/completions`
   - `GET  http://127.0.0.1:4545/v1/models`

## Configuration
- Main config: `.modelpool/config.yaml`
- Ledger (usage log): `.modelpool/ledger.sqlite`
- Override config/ledger paths with `MODELPOOL_CONFIG` and `MODELPOOL_LEDGER` env vars
- CLI/server commands, run locally with `pnpm modelpool ...` after `pnpm build`:
  - `modelpool init [--config path] [--force]`
  - `modelpool serve [--port number] [--config path]`
  - `modelpool run [--model id] [--prompt text] <prompt>`
  - `modelpool status`
  - `modelpool models`
  - `modelpool doctor`
  - `modelpool route explain [--model id] [--privacy public|private|sensitive|secret]`
  - `modelpool scan <file>`

## Profiles
Profiles define routing order and fallback for different use cases:
- **default**: Local-first with cloud fallback (Ollama → Groq)
- **public**: Free/low-cost providers first (OpenCode Go/Zen → Groq → Ollama)
- **private/sensitive/secret**: Local only (Ollama), unless explicitly allowed

## Supported Providers (MVP)
- **Ollama** (local, default for private/sensitive/secret)
- **Groq** (cloud, free/low-cost, OpenAI-compatible)
- **OpenCode Go/Zen** (configurable/experimental in v0.1; not fully verified)

> **Note:** OpenCode Go/Zen support is experimental/configurable in v0.1. Auth, wire format, and quota/rate-limit payloads are not fully verified. No hardcoded model IDs are provided by default.

## Privacy Policy
- Private, sensitive, or secret data is routed to local models (Ollama) by default
- No prompt/completion content or credentials are stored in the ledger
- No external provider fallback for secret-classified requests
- `modelpool scan <file>` and `POST /v1/modelpool/policy/check` redact supported secret patterns before returning findings
- Local privacy support is a first-order product goal

## Secret Scanner
The v0.1 scanner is deterministic and regex-based. It detects and redacts .env-style key assignments, OpenAI-style keys, GitHub tokens, JWTs, AWS access key IDs, and SSH/private key blocks. Findings expose redacted matches plus location metadata only; raw matched secret values are not returned. Known limitation: this is not full DLP or entropy analysis, so unusual credential formats may require explicit policy classification.

## Server Mode & Endpoints
- Start with `modelpool serve` (default port 4545)
- Endpoints:
  - `GET /v1/models`
  - `POST /v1/chat/completions`
  - `GET /v1/modelpool/status`
  - `POST /v1/modelpool/route/explain`
  - `POST /v1/modelpool/policy/check`
- Unsupported OpenAI endpoints return 501 Not Implemented
- Streaming is not supported in v0.1 (returns 501)

## Route Explain
- Use `modelpool route explain` or `POST /v1/modelpool/route/explain` to see provider selection, fallback reasons, and policy decisions for a given request
- Use `modelpool/free` as a routing alias when you want ModelPool to choose from the active profile instead of requiring an exact provider model ID

## Roadmap
- v0.1: MVP with Ollama, Groq, and experimental OpenCode Go/Zen support
- v0.2+: Streaming, expanded provider support, advanced policy/routing, and more

## Non-goals & Forbidden Behaviors
- No OpenRouter, Anthropic, Gemini, Fireworks, DeepInfra, or other non-MVP providers
- No dashboard, billing UI, teams, or LiteLLM replacement
- No quota bypass, unlimited access, key/account rotation, or hidden retries
- No claims of unlimited free usage or provider-limit evasion

---

For provider setup and policy details, see `docs/provider-setup.md` and `docs/policy.md`.
