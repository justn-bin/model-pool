# Roadmap (ModelPool)

## v0.1 (MVP)
- Ollama, Groq, and experimental/configurable OpenCode Go/Zen support
- Free-first routing, transparent fallback, privacy policy enforcement
- OpenAI-compatible gateway and CLI
- No streaming, no quota bypass, no unsupported providers

## v0.2+
- Streaming support
- Expanded provider support (if verified)
- Secret scanner and advanced policy/routing
- Improved route explain and diagnostics
- Additional CLI/server features

## UX Improvements
- Add human-friendly CLI output modes for `run`, `status`, `models`, and `route explain`, while keeping JSON output available for agents and scripts.
- Add guided setup commands for common local/live paths, including Ollama local-only, Groq live, and OpenCode Zen live profiles.
- Keep v0.2 focused on command UX; defer full-screen TUI/Ink-style dashboards until a real monitor use case exists.
- Expand live provider examples with verified `modelpool/free` commands, required environment variables, and safe ledger/config handling.
- Document OpenCode Zen output-token behavior: reasoning-capable models may need higher `max_tokens` before assistant content appears.
- Add clearer diagnostics when no provider is eligible, grouping blockers into actionable setup steps such as enabling a provider, adding credentials, or choosing a profile/model.
