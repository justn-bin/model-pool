# Provider Setup (ModelPool)

## Ollama (Local)
- Default for private/sensitive/secret data
- No authentication required by default
- Configure `baseUrl` and `models` in `.modelpool/config.yaml`
- Ollama must be running locally (see [Ollama docs](https://ollama.com/))

## Groq (Cloud)
- Free/low-cost OpenAI-compatible provider
- Requires `GROQ_API_KEY` (set in environment or config)
- Configure `apiKey` and `models` in `.modelpool/config.yaml`
- See [Groq docs](https://console.groq.com/)

## OpenCode Go/Zen (Experimental)
- Configurable/experimental in v0.1
- Requires `OPENCODE_API_KEY` and `baseURL` (set in environment/config)
- Only enabled if explicitly configured in `.modelpool/config.yaml`
- No hardcoded model IDs; add your own to `models` and `modelRegistry`
- Auth, wire format, and quota/rate-limit payloads are not fully verified

## Example config snippet
```yaml
providers:
  ollama:
    enabled: true
    baseUrl: http://localhost:11434
    models:
      - llama3.2
  groq:
    enabled: true
    apiKey: ${GROQ_API_KEY}
    models:
      - llama-3.3-70b-versatile
  opencode:
    enabled: false # set to true to enable
    experimental: true
    apiKey: ${OPENCODE_API_KEY}
    baseUrl: https://api.opencodedev.com
    models: [] # add your verified model IDs
```

---

See `docs/policy.md` for routing and privacy policy details.
