# Installed MCP and credentials

## Sub-features

- Each package installs through its own CLI and registers the Orrery MCP server.
- The installed bridge connects to the configured Orrery URL with the agent's scoped key.
- The Drive passes the disposable key file, never an inline key, so the file path is exercised for every bridge.

## How to get to it (user POV)

Set `ORRERY_URL` and `ORRERY_API_KEY_FILE`. Install Orrery through the harness's own install command. In a new session, ask the agent to list the workspace projects.

| Integration | Install command | Observed registration |
| --- | --- | --- |
| `codex` | temporary marketplace add + install | app-server native `list_projects` |
| `claude-code` | temporary marketplace add + install | init reports `plugin:orrery:orrery` connected |
| `antigravity` | `antigravity plugin install ./harnesses/antigravity` | prompt `call_mcp_tool`, or plugin-list registration when the provider blocks the model |
| `cursor` | manifest plus plugin directory | manifest and bridge artifact; a signed-in `cursor-agent` is optional |
| `devin` | `devin plugins install --local ./harnesses/devin` | prompt `list_projects`, or registration when the provider blocks the model |
| `gemini-cli` | `gemini extensions install ./harnesses/gemini-cli --consent --skip-settings` | `gemini mcp list` reports Connected |
| `devin-cloud` | `devin plugins install --local ./harnesses/devin-cloud` | remote Streamable HTTP `/mcp` initialize and authenticated `list_projects` |

## Driving it with the installed-package smoke test

Run `scripts/verify.sh drive "$RUN_DIR"` from the main skill. The smoke installs every package, checks the registration column above, and runs every installed local bridge through `list_projects` with the key file. It runs the Devin Cloud remote MCP with a Bearer key.

`registration`, `artifact`, and `manifest` are evidence levels, not failures. They mean a provider quota, account policy, or missing login blocked the model path, while the installed package and the real Orrery endpoint were still checked. A missing or disconnected MCP server is a hard failure.

## Gotchas

Installation success alone does not establish tool availability. The key-file path is exercised by the CLI smoke. The inline legacy key alias is exercised by `pnpm test`.

The smoke removes the temporary marketplaces and uninstalls the plugins and extensions it installed. If a run is interrupted, check `antigravity plugin list`, `devin plugins list`, and `gemini extensions list`.
