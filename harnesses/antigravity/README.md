# Orrery Plugin for Google Antigravity

Bundles Orrery run-lifecycle reporting hooks and the static `/mcp` server configuration into an
installable Antigravity plugin. One install serves the **Antigravity App**, the **Antigravity CLI**
(`agy`), and the **Antigravity IDE**: a user-scope install lands in
`~/.gemini/config/plugins/orrery/` and is synced across all three surfaces.

## Install

Requires Node.js 22 or later.

1. Configure a **Credential Source**. Either export the variables in the environment Antigravity
   inherits:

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

   The `config.json` Credential Source is the recommended setup for the Antigravity App and IDE,
   which are GUI applications and frequently launch without inheriting your shell profile.

2. Validate and install the plugin:

   ```sh
   agy plugin validate --strict ./harnesses/antigravity
   agy plugin install ./harnesses/antigravity
   agy plugin list
   ```

   Antigravity also installs directly from a GitHub repository root, so a standalone checkout of
   this plugin directory works too. This monorepo places the plugin in a subdirectory, so use the
   local path above until it is published to the Antigravity Partner Marketplace
   (`agy plugin install orrery@antigravity-plugins-partners`).

3. Review the bundled hooks under **Customizations > Installed** in the App, or `/plugin` in the CLI.

## What's Included

- **Lifecycle hooks** (`hooks.json` -> `scripts/report-hook.mjs`), declared in the named hook group
  `orrery` at the plugin root. Antigravity runs hook commands with `cwd` set to the plugin root, so
  the commands use relative paths (`node ./scripts/report-hook.mjs`).

  | Antigravity event | Orrery event |
  | --- | --- |
  | `SessionStart` | `run_started` |
  | `PreInvocation` | `run_started` |
  | `PostInvocation` | `run_heartbeat` |
  | `PreToolUse` | `run_heartbeat` |
  | `PostToolUse` | `run_heartbeat` |
  | `Stop` (`fullyIdle: true`) | `run_ended` |
  | `Stop` (`fullyIdle` absent or `false`) | `run_heartbeat` |

  Antigravity has no `SessionEnd` event, so a fully idle `Stop` is the end-of-run signal. Because
  Orrery never revives an explicitly ended run on a heartbeat, `PreInvocation` maps to `run_started`
  so turn 2 and later revive the same run cleanly.

- **Orrery MCP** (`mcp_config.json`) runs the bundled Node.js transport and connects to the
  configured Orrery instance. `orrery_wait_for_input` is marked `eager`, so the agent can call it
  directly instead of paying an extra lazy schema-discovery turn.
- **Inbox replies** use `orrery_wait_for_input` to wait inside the running harness after
  `ask_for_input`. The tool checks for the answer and renews the matching lease when needed.
- **Workflow skill** (`skills/orrery-workflow/SKILL.md`): teaches the issue lifecycle
  (`list_knowledge` -> `claim_issue` -> `update_issue` + `report_progress` with `planSteps` ->
  `ask_for_input` + `orrery_wait_for_input` -> `stop_session`). `planSteps` reporting is
  skill-guided (hooks never read tool inputs) and reinforced by `scripts/mcp-stdio.mjs` on
  `tools/list`. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical
  copy to `~/.agents/skills/orrery-workflow` and symlinks `~/.gemini/config/skills/orrery-workflow`
  to it.
- **Shared runtime** (`scripts/credentials.mjs`, `scripts/inbox-wait.mjs`, `scripts/mcp-stdio.mjs`,
  `scripts/hook-runtime.mjs`): synced verbatim from the repository's `shared/` directory and
  verified byte-for-byte by `npm test`.

## Hook stdout contract

Antigravity hooks are synchronous and must exit `0` with a JSON object on stdout. The stdout mode is
declared per event in `hooks.json` and is emitted even when stdin is empty, truncated, or malformed,
and even when Orrery is unreachable or unconfigured:

| Event | Flag | stdout |
| --- | --- | --- |
| `PreToolUse` | `--stdout=decision-allow` | `{"decision":"allow"}` |
| `SessionStart`, `PreInvocation`, `PostInvocation`, `PostToolUse`, `Stop` | `--stdout=empty-json` | `{}` |

Each handler declares `timeout: 5` seconds and the shared runtime aborts the POST after 2000 ms, so
Orrery reporting never stalls the agent loop.

## Privacy

Only an allowlist of metadata is read: `conversationId`, `modelName`, `hookEventName`, and
`fullyIdle`. Antigravity's `lastUserInput`, `transcriptPath`, `artifactDirectoryPath`,
`toolCall.args`, and `error` are never read, logged, or transmitted.

## Remote Agents

Local `stdio` plugins do not run inside `agy --remote-agent`. Remote Agents require a
Marketplace-published hosted HTTPS MCP server authenticated with OAuth or user-prompted
`variables`. Use the local App, CLI, or IDE surfaces for this Bridge Integration.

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
