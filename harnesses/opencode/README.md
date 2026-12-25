# Orrery Plugin for OpenCode V2

An **In-Process Integration** for **OpenCode V2** (`@opencode/plugin` v2.4+).
It reports run lifecycle transitions, registers Orrery's Streamable HTTP
`/mcp` endpoint, and exposes `orrery_wait_for_input` as a native OpenCode tool —
no stdio proxy, no shell hooks, and no runtime npm dependencies.

The package is a zero-dependency ESM module (`src/index.mjs` plus
`src/index.d.ts`) that runs directly on Node.js 22+. OpenCode supplies the
`@opencode/plugin` host SDK through `peerDependencies`.

## Requirements

- OpenCode V2 with `@opencode/plugin` v2.4 or newer.
- Node.js 22 or newer.
- A reachable Orrery instance and an agent API key.

## Install

```sh
opencode plugin add @forge-orbit/opencode-orrery
```

To load a local checkout or a Git spec instead, add the package to the
`plugins` array in `opencode.json` or `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "./harnesses/opencode",
    "github:forge-orbit/orrery-integrations#harnesses/opencode"
  ]
}
```

OpenCode loads one Integration instance per project location and automatically
checks npm plugins for updates every 24 hours.

## Configure

Connection details can come from plugin `options`, the process environment, or a
local `config.json`. Choose one **Credential Source**; the Integration never
mixes them.

```jsonc
{
  "plugins": [
    {
      "package": "@forge-orbit/opencode-orrery",
      "options": {
        // Use exactly one Credential Source. Inline options win over everything:
        "url": "{env:ORRERY_URL}",
        "apiKey": "{env:ORRERY_API_KEY}",
        // Or use a restricted key file instead of apiKey:
        // "apiKeyFile": "~/.config/orrery/agent.key",
        // Or use a config file when the environment is clean:
        // "configFile": "~/.config/orrery/config.json",
        "protocol": "legacy"
      }
    }
  ]
}
```

OpenCode resolves `{env:...}` and `{file:...}` in configuration before the
Integration reads `ctx.options`, so either form can supply a value. For example,
`"apiKey": "{file:~/.config/orrery/agent.key}"` reads the key file inline,
while `"apiKeyFile"` keeps the path and lets the Integration read a restricted
file at run time. A leading `~/` expands to the home directory. Relative
`apiKeyFile` and `configFile` paths resolve from the OpenCode project location,
or from the process cwd when no location is set.

### Credential Source precedence

The Integration extends **ADR 0001** with one additional rule for `ctx.options`:

1. **Plugin options only.** If any of `options.url`, `options.apiKey`, or
   `options.apiKeyFile` is non-empty, the Integration reads the connection solely
   from `ctx.options`. A partial or invalid set fails cleanly; it never borrows
   an `ORRERY_*` environment value or a `config.json`.
2. **Plugin config file only.** Otherwise, if `options.configFile` is non-empty
   and no credential `ORRERY_*` environment variable is set, the Integration
   resolves through that config file. Diagnostic settings such as
   `ORRERY_HOOK_DEBUG` and `ORRERY_HOOK_TIMEOUT_MS` are not credentials and do
   not disable this source.
3. **ADR 0001.** Otherwise the canonical rule applies: if any `ORRERY_URL`,
   `ORRERY_API_KEY`, `ORRERY_AGENT_KEY`, `ORRERY_API_KEY_FILE`, or
   `ORRERY_AGENT_KEY_FILE` environment variable is set, the environment is the
   only source; otherwise the Integration reads `ORRERY_CONFIG_FILE` →
   `$XDG_CONFIG_HOME/orrery/config.json` →
   `%APPDATA%\orrery\config.json` on Windows or
   `~/.config/orrery/config.json` on POSIX.

The two origins are never mixed. An environment URL can never borrow a key from
disk, plugin options can never borrow an environment value, and a partial set of
environment variables is an error rather than a field-by-field merge.

A config file contains a URL and a reference to a separate secret file; inline
raw keys are rejected:

```json
{
  "version": 1,
  "url": "https://orrery.example.com",
  "apiKeyFile": "agent.key"
}
```

A relative `apiKeyFile` resolves against the config file's directory. Keep the
key file restricted (for example `chmod 600`). Missing credentials never crash
OpenCode: lifecycle reporting becomes a silent no-op and MCP calls return an
actionable error.

## What it does

### Run lifecycle

The Integration subscribes non-blockingly to `ctx.event.subscribe({ signal })`.
The event stream is consumed in the background; `setup(ctx)` never waits for an
event.

| OpenCode event | Orrery event |
| --- | --- |
| `session.created` | caches `parentID`, `agent`, `model`, and `location` |
| `session.agent.selected` / `session.model.selected` | updates the cached metadata |
| `session.execution.started` (root) | `run_started` |
| `session.execution.started` (child) | `child_started` with `runKey.nativeSessionId = parentID`, `agentId = sessionID`, `agentType = agent` |
| `session.step.started` | `run_heartbeat` and authoritative `model` / `agent` cache update |
| `session.tool.called` | `run_heartbeat` |
| `session.execution.succeeded` / `failed` / `interrupted` (root) | `run_ended` |
| `session.execution.succeeded` / `failed` / `interrupted` (child) | `child_ended` with the parent run key and the child attribution |

A cache miss on an execution, step, or tool event is hydrated through
`ctx.session.get({ sessionID })`. A child session always reports the parent run
key, and `child_ended` is never emitted with `agentId: null`.

`harnessVersion` comes from `ctx.app.version`. The returned cleanup function
aborts the event subscription and any in-flight lifecycle delivery when OpenCode
unloads the Integration.

### Multi-location deduplication

OpenCode instantiates one Integration per project location, but
`ctx.event.subscribe()` delivers server-wide events. Each instance caches a
session's `location` (or hydrates it on a miss) and reports an event only when
its directory and optional workspace ID match `ctx.location`. When several
workspaces are open, each session is reported exactly once by the matching
instance; the other instances ignore it cleanly.

### Remote MCP

When credentials resolve, the Integration registers `orrery` through
`ctx.mcp.transform()`:

- `type: "remote"` with `url` set to the base URL plus `/mcp`, preserving any
  reverse-proxy subpath.
- `headers: { Authorization: "Bearer <key>" }`.
- `oauth: false`, so OpenCode does not attempt OAuth discovery.
- `codemode: false`, so the Orrery tools are exposed directly to the model.
- `protocol: "legacy"` by default, speaking MCP revisions up to `2025-11-25`;
  set `options.protocol` to `"auto"` or `"2026-07-28"` to negotiate otherwise.

If the Integration is unconfigured or its options are partial, `setup(ctx)`
still completes and no broken server is registered.

### Native `orrery_wait_for_input`

`ctx.tool.transform()` registers `orrery_wait_for_input` with
`options: { codemode: false }`. The tool delegates directly to the shared,
formally verified `waitForInput` state machine:

- It waits up to 20 seconds for an answer and renews this run's active claim
  when the lease is due or its expiry is missing, always with the original
  work-session ID.
- It streams status through `context.progress(...)`.
- `context.signal` and the Integration-unload signal both cancel the wait and
  its in-flight HTTP requests.
- Redirects are refused, so the Bearer key is never replayed to another origin.

OpenCode does not impose a short tool timeout on native tools, and its remote
MCP execution timeout (12 hours) comfortably covers the 20-second wait.

### Workflow skill

`ctx.skill.transform()` registers the bundled `orrery-workflow` skill
(`skills/orrery-workflow/SKILL.md`) with `autoinvoke: true` so the model knows
the issue lifecycle (`list_knowledge` → `claim_issue` → `update_issue` +
`report_progress` with `planSteps` → `ask_for_input` + `orrery_wait_for_input` →
`stop_session`). `planSteps` reporting is skill-guided (lifecycle event
reporting never reads tool inputs). An existing skill with the same ID
is preserved. Installing via `npx @forge-orbit/orrery-integrations` also writes
the canonical skill to `~/.agents/skills/orrery-workflow` and symlinks
`~/.config/opencode/skills/orrery-workflow`
(`%APPDATA%\opencode\skills\orrery-workflow` on Windows) to it.

## Privacy

Only an allowlist of metadata is read: `sessionID`, `parentID`, `agent`,
`model`, `ctx.app.version`, and the session `location` used for deduplication.
Prompts, messages, transcripts, tool names, tool inputs, tool outputs, and
conversation text are never read, logged, or transmitted. The API key appears
only in the MCP `Authorization` header and is never included in a lifecycle
body.

Diagnostics are opt-in. Set `ORRERY_HOOK_DEBUG` to any non-off value to receive
redacted status lines on stderr; nothing is printed by default.

## Uninstall

```sh
opencode plugin remove @forge-orbit/opencode-orrery
```

For a local directory install, remove its entry from the `plugins` array.
