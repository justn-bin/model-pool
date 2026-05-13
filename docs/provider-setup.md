# Provider Setup (ModelPool)

Keep provider credentials in environment variables and reference them from config with `${ENV_NAME}`. Do not commit raw keys.

## Ollama (Local)
- Default for private/sensitive/secret data
- No authentication required by default
- Configure `baseUrl` and `models` in `.modelpool/config.yaml`
- Ollama must be running locally (see [Ollama docs](https://ollama.com/))

Minimal config:
```yaml
providers:
  ollama:
    enabled: true
    baseUrl: http://127.0.0.1:11434
    models:
      - llama3.2
profiles:
  default:
    providers:
      - ollama
    model: llama3.2
    fallbackModels: []
privacy:
  sensitivity: private
  allowLogging: false
modelRegistry:
  - id: llama3.2
    provider: ollama
    capabilities:
      - chat
```

## Groq (Cloud)
- Free/low-cost OpenAI-compatible provider
- Requires `GROQ_API_KEY` in the environment or config
- Verified with `llama-3.3-70b-versatile`
- Good first live-provider path when local Ollama is not installed

Minimal config:
```yaml
providers:
  groq:
    enabled: true
    apiKey: ${GROQ_API_KEY}
    models:
      - llama-3.3-70b-versatile
profiles:
  default:
    providers:
      - groq
    model: llama-3.3-70b-versatile
    fallbackModels: []
privacy:
  sensitivity: public
  allowLogging: false
modelRegistry:
  - id: llama-3.3-70b-versatile
    provider: groq
    capabilities:
      - chat
```

Smoke test:
```sh
pnpm modelpool route explain --model modelpool/free --privacy public
pnpm modelpool run --model modelpool/free "Reply with exactly: live-ok"
```

## OpenCode Zen (Experimental)
- Configurable/experimental in v0.1
- Requires `OPENCODE_API_KEY` and an explicit `baseUrl`
- Verified OpenAI-compatible base URL during development: `https://opencode.ai/zen/v1`
- Verified configured model ID during development: `big-pickle`
- Model availability and response behavior may vary by account and model

Minimal config:
```yaml
providers:
  opencode:
    enabled: true
    experimental: true
    apiKey: ${OPENCODE_API_KEY}
    baseUrl: https://opencode.ai/zen/v1
    models:
      - big-pickle
profiles:
  default:
    providers:
      - opencode
    model: big-pickle
    fallbackModels: []
privacy:
  sensitivity: public
  allowLogging: false
modelRegistry:
  - id: big-pickle
    name: Big Pickle
    provider: opencode
    capabilities:
      - chat
    experimental: true
```

For reasoning-capable OpenCode Zen models, use enough output budget. With low `max_tokens`, upstream responses can spend all output on reasoning and return empty assistant content. Prefer the HTTP API when you need to set `max_tokens` explicitly:
```sh
curl -s http://127.0.0.1:4545/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"modelpool/free","messages":[{"role":"user","content":"Reply with exactly: opencode-ok"}],"max_tokens":80,"temperature":0}'
```

## Routing Alias
Use `modelpool/free` when you want ModelPool to choose from the active profile. Use a concrete model ID, such as `llama-3.3-70b-versatile` or `big-pickle`, only when you want exact-model routing.

---

See `docs/policy.md` for routing and privacy policy details.
