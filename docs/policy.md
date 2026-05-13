# Policy and Routing (ModelPool)

## Free-first Routing
- Public and eligible requests always try free/low-cost providers first (OpenCode Go/Zen, Groq)
- Private/sensitive/secret requests are routed to local models (Ollama) by default
- Fallback is transparent and only occurs when allowed by policy and provider state

## Provider Limit Respect
- No quota bypass, key/account rotation, or hidden retries
- Provider limits (rate, quota, cooldown) are strictly respected
- If all providers are blocked, the request fails with a clear error

## Privacy Policy
- Secret-classified requests never route to external providers
- Private/sensitive requests only use remotes if explicitly allowed in config
- No prompt/completion content or credentials are stored in the ledger
- `POST /v1/modelpool/policy/check` scans `content`, `prompt`, and `messages[].content`; supported secret findings upgrade the check to `secret` and return redacted output only

## Secret Scanner Scope
- `modelpool scan <file>` and policy checks redact .env-style assignments, OpenAI-style keys, GitHub tokens, JWTs, AWS access key IDs, and SSH/private key blocks
- Findings include redacted match text and location metadata; full matched secret values are not returned
- Known limitation: scanning is regex-based, not full DLP or entropy analysis

## Profiles
- **default**: Local-first, cloud fallback
- **public**: Free/low-cost first
- **private/sensitive/secret**: Local only unless explicitly allowed

## Route Groups
- `modelpool/free` preserves the active profile's free-first behavior
- `modelpool/fast` uses fresh passive p50 latency from successful routed requests, then falls back to the static order Groq, OpenCode, Ollama
- `modelpool/balanced` weighs provider priority, recent success rate, and passive latency while excluding cooling-down routes
- `modelpool/capable` follows a curated capability priority with health fallback

## Fallback, Cooldown, and Usage
- All fallback decisions are visible via `route explain` (CLI or API)
- Route explain shows provider selection, fallback reasons, and policy blocks
- Rate-limit and quota failures create cooldown metadata and never trigger key rotation or quota bypass
- `modelpool usage --json` reports aggregate metadata only: counts, failures, cooldowns, and latency summaries

## Not Supported in v0.2
- Streaming (returns 501 Not Implemented)
- Anthropic-compatible endpoints (501 Not Implemented)
- Unsupported OpenAI endpoints (501 Not Implemented)
- Live provider tests are optional; CI uses mocked providers only

## Non-goals & Forbidden Behaviors
- No OpenRouter, Anthropic, Gemini, dashboard, billing UI, teams, LiteLLM replacement, quota bypass, unlimited access, or provider-limit evasion
- No claims of unlimited free usage
- No support for providers outside OpenCode Go/Zen, Groq, and Ollama
