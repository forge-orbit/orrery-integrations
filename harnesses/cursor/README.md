# Orrery Plugin for Cursor (Grok Build)

Bundles Orrery run-lifecycle reporting hooks and the static `/mcp` server configuration into an installable Cursor (Grok Build) plugin.

## Install

Requires Node.js 22 or later.

1. Configure a **Credential Source**. Either export the variables in the environment Cursor inherits:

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

   The `config.json` Credential Source is the recommended setup on the Cursor desktop app: a
   GUI launch frequently does not inherit shell profile exports, so environment variables
   alone can leave the plugin unconfigured.

2. Add the marketplace and install the plugin from **Customize → Plugins** (or the
   [Grok Build Marketplace](https://cursor.com/marketplace)), using this repository's
   `.cursor-plugin/marketplace.json` catalog:

   ```text
   forge-orbit/orrery-integrations
   ```

   Then install `orrery@forge-orbit`. Review and trust the plugin's lifecycle hooks when Cursor prompts.

## What's Included

- **Lifecycle hooks** (`hooks/hooks.json` -> `scripts/report-hook.mjs`): reports `sessionStart`, `sessionEnd`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `subagentStart`, `subagentStop`, and `stop` to `POST /api/runs/hook` (`orrery.run.hook.v1`).
- **Orrery MCP** (`mcp.json`) runs the bundled Node.js transport through `${CURSOR_PLUGIN_ROOT}` and connects to the configured Orrery instance. Both the transport and the hooks accept an inline API key or a key file.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Workflow skill** (`skills/orrery-workflow/SKILL.md`): teaches the issue lifecycle (`list_knowledge` -> `claim_issue` -> `update_issue` + `report_progress` with `planSteps` -> `ask_for_input` + `orrery_wait_for_input` -> `stop_session`). `planSteps` reporting is skill-guided (hooks never read tool inputs) and reinforced by `scripts/mcp-stdio.mjs` on `tools/list`. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical copy to `~/.agents/skills/orrery-workflow` and symlinks `~/.cursor/skills/orrery-workflow` to it.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/inbox-wait.mjs`, `scripts/mcp-stdio.mjs`, `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and verified byte-for-byte by `npm test`.

## Cursor-Specific Behaviour

- **Fail-closed permission hooks.** Cursor blocks the action when `preToolUse` or `subagentStart` exits `0` with empty or invalid stdout. Both hooks therefore pass `--stdout=permission-allow`, so `{"permission":"allow"}` is emitted even when stdin is empty, truncated, or malformed JSON. Every other hook passes `--stdout=empty-json` and prints `{}`.
- **Plugin-root script resolution.** Plugin hooks run from the plugin root *except* `stop` and `subagentStop`, which run from the workspace root. Every hook command therefore resolves the script through `"node \"${CURSOR_PLUGIN_ROOT}/scripts/report-hook.mjs\""` rather than a relative path.
- **Guarded subagent correlation.** `child_started` and `child_ended` are emitted only when a non-empty `subagent_id` is present, correlated on `parent_conversation_id ?? conversation_id`. Cursor's documented `subagentStop` payload omits `subagent_id`; without the guard Orrery would insert an anonymous duplicate ended row and leave the started child row active forever, so an `subagentStop` without `subagent_id` degrades to a `run_heartbeat` on the parent run.
- **Allowlisted metadata only.** The hook reads conversation/session ids, `model_id` / `model`, `cursor_version`, and the subagent attribution fields. It never reads `prompt`, `transcript_path`, `tool_input`, `tool_output`, `agent_transcript_path`, `text`, or `summary`.
- **Terminal UI compatibility.** The Terminal UI's own `~/.grok/hooks/*.json` and `<project>/.grok/hooks/*.json` files use PascalCase event names, but the Terminal UI also reads the camelCase `.cursor/hooks.json` (and `.claude/settings.json`) for compatibility. Terminal UI users can therefore reuse the bundled `report-hook.mjs` unchanged by copying the same camelCase hook entries into a project `.cursor/hooks.json`; do not translate the events to PascalCase, because the mapper only recognises Cursor's camelCase Agents Window names.
- **Cloud Agents limitation.** Cursor Cloud Agents run `.cursor/hooks.json` from the repository but do **not** fire `sessionStart`, `sessionEnd`, or the MCP execution hooks, and do not read user-level `~/.cursor/hooks.json` or `~/.cursor/mcp.json`. Run lifecycle reporting is therefore incomplete on Cloud Agents; the Orrery MCP tools still work when the plugin's `mcp.json` is committed into the repository.

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORRERY_URL` | Base URL of your Orrery server (e.g. `https://orrery.example.com`). No implicit default. |
| `ORRERY_API_KEY` | Agent API key secret (also accepts `ORRERY_AGENT_KEY`). |
| `ORRERY_API_KEY_FILE` | Path to a local file containing the API key (also accepts `ORRERY_AGENT_KEY_FILE`). |
| `ORRERY_CONFIG_FILE` | Path to the local Orrery config file; used only when no credential variable above is set. |
| `CURSOR_VERSION` | Cursor's own version, exported to hook processes; used when a payload omits `cursor_version`. |
| `ORRERY_HOOK_TIMEOUT_MS` | Optional POST timeout in ms (default `2000`). |
| `ORRERY_HOOK_DEBUG` | Set to any non-off value to log redacted failures to stderr. |
| `ORRERY_HOOK_TRACE` | Optional local file path for redacted JSONL hook trace lines. |
