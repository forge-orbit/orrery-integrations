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

   …or, with no `ORRERY_*` credential variable set, point `ORRERY_CONFIG_FILE` at a local Orrery config file:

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

Gemini CLI does not hand extensions or MCP servers the full shell environment:

- An **extension** only receives standard safe variables (`HOME`, `PATH`, `TMPDIR`) plus the variables declared in the `settings` array of `gemini-extension.json`. This extension therefore declares `ORRERY_URL`, `ORRERY_API_KEY` (`sensitive: true`, stored in the OS keychain), `ORRERY_API_KEY_FILE`, and `ORRERY_CONFIG_FILE`, which both prompts for them on install and allowlists them.
- An **MCP server** additionally has every `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*KEY*`, `*AUTH*`, and `*CREDENTIAL*` variable redacted from its inherited environment unless it is explicitly listed in the server's `env` block. `mcpServers.orrery.env` forwards each Orrery credential and config-path variable with `$VARIABLE` syntax, so nothing is stripped.

Because only declared variables survive, set `ORRERY_CONFIG_FILE` explicitly when you want the `config.json` Credential Source: the implicit `$XDG_CONFIG_HOME/orrery/config.json` and `%APPDATA%\orrery\config.json` locations are not inherited by the extension's hook processes. The MCP server does forward `XDG_CONFIG_HOME` and `APPDATA`, so the transport still discovers those locations.

The manifest never sets `trust: true`; Gemini CLI rejects that option in extension MCP server entries.

## What's Included

- **Lifecycle hooks** (`hooks/hooks.json` -> `scripts/report-hook.mjs`): reports `SessionStart`, `SessionEnd`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `PreCompress`, and `BeforeModel` to `POST /api/runs/hook` (`orrery.run.hook.v1`). `SessionStart` maps to `run_started`, `SessionEnd` to `run_ended`, and everything else to `run_heartbeat`. `AfterModel` is deliberately not hooked because it fires once per streaming chunk.
- **Clean JSON stdout**: every hook declares `--stdout=empty-json`, so it prints exactly `{}` on exit `0` — including on empty or malformed stdin, an unreachable Orrery, or an unconfigured machine. Gemini CLI parses hook stdout as JSON and rejects plain text.
- **Orrery MCP** (`gemini-extension.json` -> `mcpServers.orrery`) runs the bundled Node.js transport with a 600,000 ms request timeout, so long `orrery_wait_for_input` waits fit inside Gemini CLI's budget. Both the transport and the hooks accept an inline API key or a key file.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/mcp-stdio.mjs`, `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and verified byte-for-byte by `pnpm test`.

## Privacy

Hooks read only allowlisted metadata: the hook event name, the session id, the timestamp, and `llm_request.model` on `BeforeModel`. Transcripts, prompts, prompt responses, tool inputs, tool outputs, and `llm_request.messages` are never read, logged, or transmitted. Gemini CLI exposes no version field on hook payloads, so `harnessVersion` is always reported as null.

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORRERY_URL` | Base URL of your Orrery server (e.g. `https://orrery.example.com`). No implicit default. |
| `ORRERY_API_KEY` | Agent API key secret (also accepts `ORRERY_AGENT_KEY`). |
| `ORRERY_API_KEY_FILE` | Path to a local file containing the API key (also accepts `ORRERY_AGENT_KEY_FILE`). |
| `ORRERY_CONFIG_FILE` | Path to the local Orrery config file; used only when no credential variable above is set. |
| `ORRERY_HOOK_TIMEOUT_MS` | Optional POST timeout in ms (default `2000`). |
| `ORRERY_HOOK_DEBUG` | Set to any non-off value to log redacted failures to stderr. |
| `ORRERY_HOOK_TRACE` | Optional local file path for redacted JSONL hook trace lines. |
