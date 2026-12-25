# Orrery Extension for Gemini CLI

Bundles Orrery run-lifecycle reporting hooks and the static `/mcp` server configuration into an installable Gemini CLI extension.

## Install

Requires Node.js 22 or later.

1. Install the extension from a local clone of this repository:

   ```sh
   gemini extensions install ./harnesses/gemini-cli
   ```

   Gemini CLI copies the extension into `~/.gemini/extensions/orrery/`. Use `gemini extensions link ./harnesses/gemini-cli` while developing so edits take effect without reinstalling. `gemini extensions install` does not support a subdirectory of a Git URL, so a Git install needs a clone, a mirror repository, or a release archive with `gemini-extension.json` at its root.

2. Configure a **Credential Source**. Gemini CLI prompts for the extension's declared settings during install; change them later with:

   ```sh
   gemini extensions config orrery
   ```

   Either provide the environment variables (exported in the shell that starts Gemini CLI):

   ```sh
   export ORRERY_URL="https://orrery.example.com"
   export ORRERY_API_KEY="orr_ak_..."
   # or: export ORRERY_API_KEY_FILE="$HOME/.config/orrery/agent.key"
   ```

   …or, with no `ORRERY_*` credential variable set, create a local Orrery config file at `$XDG_CONFIG_HOME/orrery/config.json` (or `~/.config/orrery/config.json`, or `%APPDATA%\orrery\config.json` on Windows; override with `ORRERY_CONFIG_FILE`):

   ```json
   {
     "version": 1,
     "url": "https://orrery.example.com",
     "apiKeyFile": "agent.key"
   }
   ```

   A relative `apiKeyFile` resolves against the config file's directory and a leading `~/` expands to your home directory. Raw inline keys in `config.json` are rejected: keep the key in a separate restricted file.

   The two sources are never mixed. Setting any `ORRERY_*` credential variable disables the config file completely, so an environment URL can never borrow a key from disk. Unconfigured hooks are silent exit-`0` no-ops; the MCP transport returns an actionable error.

3. Restart Gemini CLI and run `/mcp` to confirm the `orrery` server is connected.

## Environment sanitization

Gemini CLI sanitizes subprocess environments in two places, and this extension declares exactly what it needs in each:

- **Hooks** run with the CLI's own environment after its pattern-based sanitizer removes secret-shaped names (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*KEY*`, `*AUTH*`, `*CREDENTIAL*`, …). The `settings` array in `gemini-extension.json` allowlists the four canonical Orrery variables past that sanitizer — `ORRERY_URL`, `ORRERY_API_KEY` (`sensitive: true`, stored in the OS keychain), `ORRERY_API_KEY_FILE`, and `ORRERY_CONFIG_FILE` — and prompts for them on install. Non-secret variables such as `XDG_CONFIG_HOME`, `APPDATA`, and `ORRERY_URL` pass through unchanged, so the default `config.json` locations still resolve under hooks.
- **The MCP server** additionally redacts secret-shaped variables from its inherited environment unless the server's `env` block lists them. `mcpServers.orrery.env` forwards all eight names with `$VARIABLE` syntax, which also exposes the `ORRERY_AGENT_KEY` / `ORRERY_AGENT_KEY_FILE` aliases to the transport. Gemini CLI expands an unset `$VARIABLE` to an empty string, so an absent value never borrows another one.

Keep `settings` to the four canonical variables so `gemini extensions config orrery` stays short; the agent-key aliases are honoured by the MCP transport only, not by hooks. To use the `config.json` Credential Source with hooks, either rely on the default `$XDG_CONFIG_HOME/orrery/config.json` (`%APPDATA%\orrery\config.json` on Windows) or set `ORRERY_CONFIG_FILE` explicitly.

The manifest never sets `trust: true`; Gemini CLI rejects that option in extension MCP server entries.

## What's Included

- **Lifecycle hooks** (`hooks/hooks.json` -> `scripts/report-hook.mjs`): reports `SessionStart`, `SessionEnd`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `PreCompress`, and `BeforeModel` to `POST /api/runs/hook` (`orrery.run.hook.v1`). `SessionStart` maps to `run_started`, `SessionEnd` to `run_ended`, and everything else to `run_heartbeat`. `AfterModel` is deliberately not hooked because it fires once per streaming chunk.
- **Clean JSON stdout**: every hook declares `--stdout=empty-json`, so it prints exactly `{}` on exit `0` — including on empty or malformed stdin, an unreachable Orrery, or an unconfigured machine. Gemini CLI parses hook stdout as JSON and rejects plain text.
- **Orrery MCP** (`gemini-extension.json` -> `mcpServers.orrery`) runs the bundled Node.js transport with a 600,000 ms request timeout, so long `orrery_wait_for_input` waits fit inside Gemini CLI's budget. The transport accepts an inline API key, a key file, or the local `config.json`; hooks receive the same four canonical settings variables.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Workflow skill** (`skills/orrery-workflow/SKILL.md`): teaches the issue lifecycle (`list_knowledge` -> `claim_issue` -> `update_issue` + `report_progress` with `planSteps` -> `ask_for_input` + `orrery_wait_for_input` -> `stop_session`). `planSteps` reporting is skill-guided (hooks never read tool inputs) and reinforced by `scripts/mcp-stdio.mjs` on `tools/list`. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical copy to `~/.agents/skills/orrery-workflow` and symlinks `~/.gemini/skills/orrery-workflow` to it.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/inbox-wait.mjs`, `scripts/mcp-stdio.mjs`, `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and verified byte-for-byte by `pnpm test`.

## Privacy

Hooks read only allowlisted metadata: the hook event name, the session id, the timestamp, and `llm_request.model` on `BeforeModel`. Transcripts, prompts, prompt responses, tool inputs, tool outputs, and `llm_request.messages` are never read, logged, or transmitted. Gemini CLI exposes no version field on hook payloads, so `harnessVersion` is always reported as null.

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORRERY_URL` | Base URL of your Orrery server (e.g. `https://orrery.example.com`). No implicit default. |
| `ORRERY_API_KEY` | Agent API key secret. Hooks read only this name; the MCP transport also accepts `ORRERY_AGENT_KEY`. |
| `ORRERY_API_KEY_FILE` | Path to a local file containing the API key. Hooks read only this name; the MCP transport also accepts `ORRERY_AGENT_KEY_FILE`. |
| `ORRERY_CONFIG_FILE` | Path to the local Orrery config file; used only when no credential variable above is set. |
| `ORRERY_HOOK_TIMEOUT_MS` | Optional POST timeout in ms (default `2000`). |
| `ORRERY_HOOK_DEBUG` | Set to any non-off value to log redacted failures to stderr. |
| `ORRERY_HOOK_TRACE` | Optional local file path for redacted JSONL hook trace lines. |
