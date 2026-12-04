# Strict non-mixing credential fallback via local config file

Status: accepted

Every Integration resolves Orrery connection settings from exactly one **Credential Source**: if any `ORRERY_URL`, `ORRERY_API_KEY`, `ORRERY_AGENT_KEY`, `ORRERY_API_KEY_FILE`, or `ORRERY_AGENT_KEY_FILE` environment variable is non-empty, the runtime reads from the environment only and ignores disk config; otherwise it reads a local `config.json` (`ORRERY_CONFIG_FILE` → `$XDG_CONFIG_HOME/orrery/config.json` → `%APPDATA%\orrery\config.json` on Windows or `~/.config/orrery/config.json` on Unix) containing `{ "version": 1, "url", "apiKeyFile" }`.

## Considered Options

- **Environment variables only**: Breaks desktop GUI harnesses (Cursor, Devin Desktop, Antigravity App/IDE) that do not inherit shell profiles, and fails when harnesses like Gemini CLI sanitize `*KEY*`/`*TOKEN*` environment variables.
- **Field-by-field merge (env overrides file)**: Dangerous—an `ORRERY_URL` set in a local test shell could accidentally transmit a production key loaded from `config.json`.
- **Inline `apiKey` inside `config.json`**: Rejected so secrets remain isolated in a dedicated `0600` file referenced by `apiKeyFile` (resolved relative to the config file's directory, with `~/` expansion).

## Consequences

- Missing or incomplete credentials make lifecycle hooks a silent, non-blocking no-op (no implicit `http://localhost:8080` default) and fail MCP calls with an actionable error.
- Both Bridge Integrations, In-Process Integrations, and the future TUI installer (`#3`) share one cross-platform credential contract.
