# Orrery MCP Integration for Devin Cloud

A lightweight Cloud MCP Integration that connects Devin Cloud sessions to Orrery's remote
Streamable HTTP `/mcp` endpoint and teaches the session how to report run progress with
explicit check-in tools.

This bundle contains **no scripts and no lifecycle hooks**: it ships an MCP configuration, a
workflow skill, and a logo.

## Why Cloud does not use local hooks

The Devin Local Bridge Integration in
[`harnesses/devin/`](https://github.com/forge-orbit/orrery-integrations/tree/main/harnesses/devin)
reports run lifecycle events from command hooks that run on your machine. Devin Cloud cannot
support that contract:

- **Cloud sessions never fire `SessionEnd`.** A run started from a cloud hook could never be
  ended, so Orrery would show runs that stay active forever.
- **Devin Cloud has no outbound session webhooks.** Devin Automations webhooks are inbound only,
  so there is no push channel to report lifecycle events on.
- **Plugin command hooks in Cloud are best effort and fail open**, and their credentials come
  from managed-manifest `env` entries rather than from your local Credential Source, so the
  strict non-mixing credential contract cannot be enforced there.
- **Cloud `SessionStart` runs asynchronously in the background** and re-fires with `resume` on
  every wake from sleep, so a hook-based `run_started` cannot reliably mark the start of work.

Devin Cloud therefore uses the remote Streamable HTTP `/mcp` endpoint plus the explicit
`orrery_run_checkin` tool, driven by the bundled `orrery-workflow` skill. Nothing is installed
or executed on the session VM.

## Install

1. In [Devin Customize](https://app.devin.ai/customize), open the **Plugins** tab and choose the
   scope you want (personal, organization, or enterprise).

2. **Add plugin -> From repository** and enter:

   ```text
   forge-orbit/orrery-integrations
   ```

   with the subdirectory:

   ```text
   harnesses/devin-cloud
   ```

   You can also install from the CLI, which records the plugin in your personal scope:

   ```sh
   devin plugins install forge-orbit/orrery-integrations#harnesses/devin-cloud
   ```

3. Connect the MCP server. The plugin declares two Connect-sheet placeholders and no secrets, so
   the `orrery` row on the **MCPs** tab shows a **Connect** button. Fill in:

   | Placeholder | Value |
   | --- | --- |
   | `ORRERY_URL` | Base URL of your Orrery server, e.g. `https://orrery.example.com` |
   | `ORRERY_TOKEN` | The agent API key secret issued by that Orrery instance |

   Values are read only from this server's Connect sheet — never from organization or session
   secrets. An organization or enterprise admin can connect one shared service-account key, or
   each member can connect a personal key.

4. Start a new session so the plugin content is loaded, then invoke `/orrery-cloud:orrery-workflow`
   or let the agent pick the skill up from its description.

## What's Included

- **Remote MCP** (`.mcp.json`): a Streamable HTTP declaration for `${ORRERY_URL}/mcp` with an
  `Authorization: Bearer ${ORRERY_TOKEN}` header. There is no `transport` field, so Devin uses
  Streamable HTTP. No stdio proxy and no local process is involved.
- **Orrery workflow skill** (`skills/orrery-workflow/SKILL.md`): teaches a cloud session to call
  `orrery_run_checkin` at start, heartbeat, and end; to orient with `list_knowledge` and save
  tagged findings with `create_knowledge`/`update_knowledge`; to claim an issue; to report
  progress via `update_issue` and skill-guided `report_progress` (`planSteps`); and to ask for
  human input and read the answer.
- **Logo** (`assets/logo.svg`): the bundled 1:1 icon.

## Security

- The plugin ships **zero hardcoded secrets**. Every credential is a `${NAME}` placeholder that
  the installing admin fills in on the server's Connect sheet.
- `ORRERY_TOKEN` is a bearer credential: treat it like a password, and issue a workspace-scoped
  agent key rather than an administrator key.

## Local Devin CLI and Devin Desktop

Cloud and local are separate on purpose. For Devin CLI and Devin Desktop (formerly Windsurf),
install the Bridge Integration in
[`harnesses/devin/`](https://github.com/forge-orbit/orrery-integrations/tree/main/harnesses/devin),
which reports lifecycle events from local command hooks and runs the bundled stdio MCP proxy.
