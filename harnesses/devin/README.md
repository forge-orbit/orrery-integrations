# Orrery Plugin for Devin CLI and Devin Desktop

Bundles Orrery run-lifecycle reporting hooks and the static `/mcp` server configuration into one installable Devin plugin.

Devin Desktop ("Devin Local") shares its agent harness, plugin format, hooks, and MCP configuration with Devin CLI, so this single plugin covers **both** surfaces. Legacy Windsurf installs import `.windsurf/` files automatically, so the same install also serves former Windsurf users.

## Install

Requires Node.js 22 or later.

1. Configure a **Credential Source**. Either export the variables in the environment Devin inherits:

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

   The `config.json` source matters most on **Devin Desktop**, which is a GUI app and frequently
   launches without inheriting your shell profile exports.

2. Install the plugin from this repository's subdirectory.

   ```sh
   # Synced to your personal scope: Devin CLI, Devin Desktop, and Devin Cloud
   devin plugins install forge-orbit/orrery-integrations#harnesses/devin

   # Or link a local checkout on this machine only
   devin plugins install --local ./harnesses/devin
   ```

   `devin plugins info orrery` lists the skills, hooks, and MCP servers the plugin adds.

3. Allowlist Orrery's MCP tools so the agent does not prompt for approval on every call. Devin
   prompts for approval on `mcp__<server>__<tool>` by default. Add the server-wide pattern to
   the `permissions` section of `.devin/config.json` (project) or `~/.config/devin/config.json`
   (user; `%APPDATA%\devin\config.json` on Windows):

   ```json
   {
     "permissions": {
       "allow": ["mcp__orrery__*"]
     }
   }
   ```

   Narrower entries such as `mcp__orrery__list_projects` also work, and a skill's `allowed-tools`
   frontmatter auto-approves the tools it lists while the skill runs.

4. Run `/hooks` in Devin to review the loaded lifecycle hooks.

## What's Included

- **Lifecycle hooks** (`hooks.json` at the plugin root -> `scripts/report-hook.mjs`): reports
  `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, and
  `PostCompaction` to `POST /api/runs/hook` (`orrery.run.hook.v1`).
  - `SessionStart` -> `run_started`, `SessionEnd` -> `run_ended`, and every other event ->
    `run_heartbeat`.
  - Devin sends no model or application version on its lifecycle payloads, so `model` and
    `harnessVersion` are always reported as `null` rather than invented.
  - Only `hook_event_name` and `session_id` are read. Prompts, tool inputs, tool outputs, and
    compaction summaries are never read, logged, or transmitted.
  - Hooks are best effort and fail open: they always exit `0`, write nothing to stdout, and
    swallow network or timeout errors.
- **Orrery MCP** (`.mcp.json`) runs the bundled Node.js transport and connects to the configured
  Orrery instance. Both the transport and the hooks accept an inline API key or a key file.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after
  `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Workflow skill** (`skills/orrery-workflow/SKILL.md`): teaches the issue lifecycle
  (`list_knowledge` -> `claim_issue` -> `update_issue` + `report_progress` with `planSteps` ->
  `ask_for_input` + `orrery_wait_for_input` -> `stop_session`). `planSteps` reporting is
  skill-guided (hooks never read tool inputs) and reinforced by `scripts/mcp-stdio.mjs` on
  `tools/list`. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical
  copy to `~/.agents/skills/orrery-workflow` and symlinks `~/.config/devin/skills/orrery-workflow`
  (`%APPDATA%\devin\skills\orrery-workflow` on Windows) to it.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/inbox-wait.mjs`, `scripts/mcp-stdio.mjs`,
  `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and
  verified byte-for-byte by `pnpm test`.

## Devin Cloud

This plugin declares `"platforms": ["local"]`, so it activates on Devin CLI and Devin Desktop only.
Devin Cloud sessions never fire `SessionEnd` and expose no outbound session webhooks, so Cloud
uses a separate lightweight Cloud MCP Integration instead: see
[`harnesses/devin-cloud/`](https://github.com/forge-orbit/orrery-integrations/tree/main/harnesses/devin-cloud).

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
