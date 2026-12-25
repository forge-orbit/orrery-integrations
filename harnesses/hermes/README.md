# Orrery for Hermes Agent

Native **In-Process Integration** for [Hermes Agent](https://github.com/NousResearch/hermes-agent). It reports lifecycle transitions to Orrery, exposes the native `orrery_wait_for_input` tool, and can wire Orrery's Streamable HTTP `/mcp` server into Hermes.

Requires Python 3.10+ and **no third-party packages** at runtime. Hermes loads the Integration in-process, so there is no stdio proxy and no background subprocess.

## Install

Hermes plugins are global/profile-scoped: they live under `~/.hermes/plugins/` (or the active profile's plugin directory) and are **disabled by default**. Hermes does not load project-local `.hermes/plugins/` directories.

```sh
hermes plugins install forge-orbit/orrery-integrations/harnesses/hermes --enable --yes-deps
```

The repository supports monorepo subdirectory installs (`--yes-deps` avoids an interactive prompt caused by `pyproject.toml`, even though this package has zero runtime dependencies). For a reproducible install, pin a full 40-character commit SHA:

```sh
hermes plugins install forge-orbit/orrery-integrations/harnesses/hermes \
  --ref 0123456789abcdef0123456789abcdef01234567 --enable --yes-deps
```

For an offline/local checkout, copy `./harnesses/hermes` into `~/.hermes/plugins/orrery` and enable it (`hermes plugins enable orrery`), because `hermes plugins install` parses bare filesystem paths as GitHub `owner/repo` shorthand.

Validate the package before installing:

```sh
hermes plugins validate ./harnesses/hermes
hermes plugins doctor ./harnesses/hermes
```

`--enable` adds the Integration to `plugins.enabled` in the active profile's `config.yaml`. To enable an existing install later, run `hermes plugins enable orrery`.

## Connect Hermes to Orrery MCP

A native `plugin.yaml` package cannot declare `mcp_servers` entries. Add Orrery's remote server with the helper command:

```sh
hermes orrery setup
```

The command adds or updates exactly one `mcp_servers.orrery` block and leaves the rest of `~/.hermes/config.yaml` untouched:

```yaml
mcp_servers:
  orrery:
    url: "${ORRERY_URL}/mcp"
    headers:
      Authorization: "Bearer ${ORRERY_API_KEY}"
    timeout: 300
```

Preview the change without writing:

```sh
hermes orrery setup --dry-run
printf '%s\n' 'ORRERY_URL=https://orrery.example.com' 'ORRERY_API_KEY=orr_ak_...' >> ~/.hermes/.env
```

Hermes resolves `${VAR}` and `${env:VAR}` references from the active profile's `~/.hermes/.env`, falling back to the process environment. A remote URL/header reference that cannot resolve fails closed instead of sending a literal placeholder.

The bundled native `orrery_wait_for_input` tool does **not** require `mcp_servers.orrery`; it calls Orrery's `/mcp` endpoint directly. The MCP entry additionally exposes Orrery's other project tools (`claim_issue`, `ask_for_input`, `stop_session`, and so on) to the model.

## Credentials

The Integration follows the repository-wide **Credential Source** contract (ADR 0001): it reads exactly one origin and never mixes the two.

### Environment source

If **any** of these variables is non-empty, only the environment is read:

- `ORRERY_URL`
- `ORRERY_API_KEY`
- `ORRERY_AGENT_KEY`
- `ORRERY_API_KEY_FILE`
- `ORRERY_AGENT_KEY_FILE`

Set `ORRERY_URL` and either `ORRERY_API_KEY` / `ORRERY_AGENT_KEY` or their `_FILE` variants. Hermes stores values in `~/.hermes/.env` (loading them into the process) or you can export them in the shell that starts Hermes. A partial environment is an error; it never borrows the missing value from `config.json`.

### Local `config.json` source

When no Orrery variable is set, the Integration resolves one path by strict precedence and does not fall through from a configured higher-precedence path:

1. `ORRERY_CONFIG_FILE`
2. `$XDG_CONFIG_HOME/orrery/config.json`
3. Windows: `%APPDATA%\orrery\config.json`
4. POSIX: `~/.config/orrery/config.json`

```json
{
  "version": 1,
  "url": "https://orrery.example.com",
  "apiKeyFile": "agent.key"
}
```

`apiKeyFile` is required and resolves relative to the config file's directory; a leading `~/` expands to your home directory. Inline `apiKey`, `agentKey`, `key`, `token`, `secret`, and `password` fields are rejected. There is no implicit `localhost` default.

## Non-blocking privacy guarantee

- **Allowlisted metadata only.** Hooks report event names, session/subagent IDs, timestamps, and optional model/version strings. `pre_llm_call` carries `user_message` and `conversation_history`, and `post_tool_call` carries `args` and `result`; the Integration never reads, logs, or transmits any of them. Subagent goals, summaries, and tool-call history are ignored for the same reason.
- **Off the agent loop.** Each callback only enqueues a report on a bounded queue. A daemon worker performs the HTTP POST with a short timeout. A stalled or unreachable Orrery server cannot delay a turn or tool call, and a full queue drops reports instead of blocking.
- **Bounded teardown.** `on_session_finalize` flushes pending reports for at most 1.5 seconds, so quitting is never held hostage by a slow server.
- **No fail-closed policy hooks.** The Integration never registers `pre_tool_call`; Hermes fails that hook closed on timeout or error, which could block every tool. It registers only observer/turn hooks.
- **Redacted diagnostics.** Credential-shaped strings are removed from any error returned by `orrery_wait_for_input`.
- **Redirect refusal.** Every `/mcp` and `/api/runs/hook` request refuses HTTP 3xx responses so a bearer token is never replayed to another origin.

## Lifecycle mapping

| Hermes hook | Orrery event | Notes |
| --- | --- | --- |
| `on_session_open`, `on_session_start` | `run_started` | Fires when a session is created or resumed |
| `pre_llm_call` | `run_started` (root) / `run_heartbeat` (child) | Always returns `None`; a root turn revives a run ended by the previous turn |
| `post_tool_call` | `run_heartbeat` | Runs after each tool call |
| `on_session_end` | `run_ended` | Fires at each turn finalization |
| `on_session_finalize` | `run_ended` | Session teardown plus a bounded queue flush |
| `agent_loop_stopped` | `run_ended` | Uses `session_id`, then `session_key` |
| `subagent_start` | `child_started` | Keyed to the parent run with the child ID as `agentId` |
| `subagent_stop` | `child_ended` | Degrades to a parent `run_heartbeat` when no child ID is present |

## Inbox wait & workflow skill

When a claimed issue needs a human decision, the agent calls `ask_for_input` and then `orrery_wait_for_input` with `issueId`, `questionId`, `runId`, and `sessionId`. The tool waits up to 20 seconds. If the run's claim is due for renewal, it renews with the original work-session ID; a replacement claim can never be kept alive by a delayed wait. Call the tool again while the question remains open.

`register(ctx)` also registers the bundled `orrery-workflow` skill (`skills/orrery-workflow/SKILL.md`) via `ctx.register_skill(...)`, teaching knowledge search and tagging (`list_knowledge`, `create_knowledge`, `update_knowledge`), issue claiming, progress updates and skill-guided `report_progress` (`planSteps`; hooks never read tool inputs), inbox waits, and clean session closeout. Installing via `npx @forge-orbit/orrery-integrations` also writes the canonical skill to `~/.agents/skills/orrery-workflow` and symlinks `~/.hermes/skills/orrery-workflow` to it.

## Development

Run the zero-dependency test suite from the repository root:

```sh
python3 -m unittest discover -s harnesses/hermes/tests -p 'test_*.py' -v
```

The suite starts real loopback Orrery servers to exercise JSON and SSE replies, redirect refusal, credential precedence, non-blocking delivery, and the `hermes orrery setup` YAML update.
