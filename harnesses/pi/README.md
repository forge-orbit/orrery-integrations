# Orrery for Pi

The Orrery In-Process Integration for [Pi](https://github.com/earendil-works/pi)
(`@earendil-works/pi-coding-agent` 1.8+). It connects Pi sessions to Orrery with
four things:

- lifecycle reporting for `run_started`, `run_heartbeat`, and `run_ended`;
- Orrery's remote Streamable HTTP `/mcp` endpoint, registered with
  `exposure: "direct"` so its tools appear directly to the model;
- a native `orrery_wait_for_input` tool with lease renewal and `signal`
  cancellation, so waiting for a human never leaves Pi's process; and
- the bundled `orrery-workflow` skill (`skills/orrery-workflow/SKILL.md`,
  declared via `pi.skills` in `package.json`), teaching knowledge search and
  tagging (`list_knowledge`, `create_knowledge`, `update_knowledge`), issue
  claiming, skill-guided `report_progress` (`planSteps`, since Pi hooks never
  read tool inputs), inbox waits, and session closeout. Installing via
  `npx @forge-orbit/orrery-integrations` also writes the canonical skill to
  `~/.agents/skills/orrery-workflow` and symlinks
  `~/.pi/agent/skills/orrery-workflow` to it.

The package is zero-dependency ESM (`.mjs` + `.d.ts`). Pi provides the
`@earendil-works/pi-coding-agent` and `typebox` peer dependencies; there is no
build step and no `npm install` inside the package.

## Install

Install the published package globally:

```sh
pi install npm:@forge-orbit/pi-orrery
```

Or install this checkout directly:

```sh
pi install ./harnesses/pi
```

Prefer a global install (without `-l`). Project-local installs are written to
`.pi/settings.json` and do not load until Pi grants **Project Trust** to the
project. A global install loads in every repository without an extra prompt.

## Credentials

Use exactly one **Credential Source** (ADR 0001). Orrery never combines values
from the two sources.

**Environment variables:**

```sh
export ORRERY_URL=https://orrery.example.com
export ORRERY_API_KEY=orr_ak_...
```

`ORRERY_API_KEY_FILE`, `ORRERY_AGENT_KEY`, and `ORRERY_AGENT_KEY_FILE` are also
accepted. If any Orrery credential variable is non-empty, the environment is the
only source and `config.json` is ignored.

**Local config file:** when no Orrery credential variable is set, the
Integration reads `ORRERY_CONFIG_FILE`, then
`$XDG_CONFIG_HOME/orrery/config.json` (or `%APPDATA%\orrery\config.json` on
Windows, or `~/.config/orrery/config.json` on POSIX):

```json
{
  "version": 1,
  "url": "https://orrery.example.com",
  "apiKeyFile": "agent.key"
}
```

`apiKeyFile` is resolved relative to the config file's directory. Keep it in a
separate `0600` file; never put an inline key in `config.json`. There is no
implicit localhost default, and any reverse-proxy subpath in `url` is preserved
when `/api/runs/hook` and `/mcp` are appended.

## MCP registration and the `--no-mcp` fallback

When credentials resolve, the extension calls:

```js
pi.registerMcpServer("orrery", {
  url: "<base>/mcp",
  headers: { Authorization: "Bearer <key>" },
  exposure: "direct",
  timeout: 60,
});
```

If Pi runs with `--no-mcp`, if a third-party extension replaces `/mcp`, or if
registration throws, the extension never crashes. The wait tool is still
registered, and alternate MCP servers can be configured in Pi's own file,
`~/.pi/agent/mcp.json`:

```json
{
  "mcpServers": {
    "orrery": {
      "url": "${ORRERY_URL}/mcp",
      "headers": { "Authorization": "Bearer ${ORRERY_API_KEY}" },
      "exposure": "direct",
      "timeout": 60
    }
  }
}
```

A file-configured server named `orrery` takes precedence over the programmatic
registration. With a replacement `/mcp` extension, use that extension's own
Orrery configuration and reload Pi.

## Lifecycle reporting

Reports use `orrery.run.hook.v1` and are posted to
`<base>/api/runs/hook` with the resolved bearer key. Redirects are refused.

| Pi event | Orrery event |
| --- | --- |
| `session_start`, `before_agent_start`, `agent_start` | `run_started` (deduplicated per active session) |
| `turn_start`, `tool_execution_start`, `tool_execution_end`, `agent_settled` | `run_heartbeat` |
| `session_shutdown` | `run_ended` |

`nativeSessionId` comes from `ctx.sessionManager.getSessionId()` and is never
invented. `model` is `provider/id`, refreshed on `model_select`; an unavailable
model or version is reported as `null`. `harnessVersion` is Pi's exported
`VERSION`, resolved lazily so a missing host package degrades to `null`.

The report body contains only allowlisted metadata: `schema`, `event`, `runKey`
(with `harness: "pi"` and the native session ID), `model`, `harnessVersion`, and
`at`. Prompts, messages, transcripts, tool arguments, and tool outputs are never
read, logged, or transmitted. Pi has no native subagents, so this Integration
does not emit child run events.

## Non-blocking guarantee

Pi's `ExtensionRunner.emit()` awaits each handler in order. Every lifecycle
handler except shutdown therefore starts its HTTP report without awaiting it, so
Orrery telemetry can never delay a turn or a tool call. `session_shutdown` waits
for `run_ended` only up to a bounded 1.5 seconds, so a stalled Orrery server
cannot hold Pi open.

## Inbox wait

`orrery_wait_for_input` is a native in-process tool (`exposure: "direct"`). It:

- waits up to 20 seconds for an inbox answer and may be called again;
- inspects and renews the run's active claim only with the original work-session
  ID, so a delayed wait can never keep a replacement claim alive;
- forwards safe status updates through Pi's `onUpdate` progress callback;
- aborts promptly when Pi cancels the tool through `signal`;
- refuses HTTP redirects; and
- returns an actionable, credential-redacted error when Orrery is unconfigured
  or unreachable.

## Files

- `src/index.mjs` — the Pi extension entry point.
- `src/index.d.ts` — hand-written declarations for the public helpers.
- `skills/orrery-workflow/SKILL.md` — verbatim copy of
  `shared/skills/orrery-workflow/SKILL.md`, registered via `pi.skills`.
- `src/shared/` — verbatim copies of `shared/credentials.mjs`,
  `shared/inbox-wait.mjs`, and `shared/hook-runtime.mjs`, produced by
  `node scripts/sync-shared.mjs`. Edit the canonical files in `shared/`, never
  these copies.
