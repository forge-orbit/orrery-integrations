# Orrery Plugin for Codex CLI

Bundles Orrery run-lifecycle reporting hooks and the static `/mcp` server configuration into an installable Codex plugin.

## Install

Requires Node.js 22 or later.

1. Configure a **Credential Source**. Either export the variables in the environment Codex inherits:

   ```sh
   export ORRERY_URL="https://orrery.example.com"
   export ORRERY_API_KEY="orr_ak_..."
   # or: export ORRERY_API_KEY_FILE="$HOME/.config/orrery/agent.key"
   ```

   …or, with no `ORRERY_*` credential variable set, create a local Orrery config file at
   `$XDG_CONFIG_HOME/orrery/config.json` (or `~/.config/orrery/config.json`, or
   `%APPDATA%\orrery\config.json` on Windows; override with `ORRERY_CONFIG_FILE`):

   ```json
   {
     "version": 1,
     "url": "https://orrery.example.com",
     "apiKeyFile": "agent.key"
   }
   ```

   A relative `apiKeyFile` resolves against the config file's directory and a leading `~/`
   expands to your home directory. Raw inline keys in `config.json` are rejected: keep the
   key in a separate restricted file.

   The two sources are never mixed. Setting any `ORRERY_*` credential variable disables the
   config file completely, so an environment URL can never borrow a key from disk.
   Unconfigured hooks are silent exit-`0` no-ops; the MCP transport returns an actionable error.

2. Add the marketplace and install the plugin.

   ```sh
   codex plugin marketplace add forge-orbit/orrery-integrations
   codex plugin add orrery@forge-orbit
   ```
3. Open `/hooks` in Codex to review and trust the plugin's lifecycle hooks.

> **Note:** OpenAI restricts plugins containing lifecycle hooks from the public cloud directory, so this plugin is distributed through this repository marketplace.

## What's Included

- **Lifecycle hooks** (`hooks/hooks.json` -> `scripts/report-hook.mjs`): reports `SessionStart`, `SessionEnd`, `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SubagentStart`, and `SubagentStop` to `POST /api/runs/hook` (`orrery.run.hook.v1`).
- **Orrery MCP** (`.mcp.json`) runs the bundled Node.js transport and connects to the configured Orrery instance. Both the transport and the hooks accept an inline API key or a key file.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Workflow skill** (`skills/orrery-workflow/SKILL.md`, declared via `"skills": "./skills/"` in `.codex-plugin/plugin.json`): teaches the issue lifecycle (`list_knowledge` -> `claim_issue` -> `update_issue` + `report_progress` with `planSteps` -> `ask_for_input` + `orrery_wait_for_input` -> `stop_session`). `planSteps` reporting is skill-guided (hooks never read tool inputs) and reinforced by `scripts/mcp-stdio.mjs` on `tools/list`. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical copy to `~/.agents/skills/orrery-workflow` and symlinks `~/.codex/skills/orrery-workflow` to it.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/inbox-wait.mjs`, `scripts/mcp-stdio.mjs`, `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and verified byte-for-byte by `npm test`.

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORRERY_URL` | Base URL of your Orrery server (e.g. `https://orrery.example.com`). No implicit default. |
| `ORRERY_API_KEY` | Agent API key secret (also accepts `ORRERY_AGENT_KEY`). |
| `ORRERY_API_KEY_FILE` | Path to a local file containing the API key (also accepts `ORRERY_AGENT_KEY_FILE`). |
| `ORRERY_CONFIG_FILE` | Path to the local Orrery config file; used only when no credential variable above is set. |
| `ORRERY_CODEX_VERSION` | Optional Codex CLI version to record; omitted stores `unknown`. |
| `ORRERY_HOOK_TIMEOUT_MS` | Optional POST timeout in ms (default `3000`). |
| `ORRERY_HOOK_DEBUG` | Set to any non-off value to log redacted failures to stderr. |
| `ORRERY_HOOK_TRACE` | Optional local file path for redacted JSONL hook trace lines. |
