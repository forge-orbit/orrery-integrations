# Installed MCP and credentials

## Sub-features

- Each package installs through its own CLI when that CLI is available.
- A missing CLI takes the package-only path: validate its manifest and run its real packaged MCP command against disposable Orrery.
- The installed bridge connects to the configured Orrery URL with the agent's scoped key.
- The drive passes the disposable key file, never an inline key, so the file path is exercised for every bridge.

## How to get to it (user POV)

Set `ORRERY_URL` and `ORRERY_API_KEY_FILE`. Install Orrery through the harness's own install command, or skip that harness entirely and let the drive use its package-only path. In a new session, ask the agent to list the workspace projects.

| Integration | CLI path | Package-only path |
| --- | --- | --- |
| `codex` | temporary marketplace add + install | not used; Codex is required |
| `claude-code` | temporary marketplace add + install | not used; Claude Code is required |
| `antigravity` | `antigravity plugin install ./harnesses/antigravity` | manifest plus packaged MCP bridge |
| `cursor` | signed-in `cursor-agent` plugin directory | manifest plus packaged MCP bridge |
| `devin` | `devin plugins install --local ./harnesses/devin` | manifest plus packaged MCP bridge |
| `gemini-cli` | `gemini extensions install ./harnesses/gemini-cli --consent --skip-settings` | manifest plus packaged MCP bridge |
| `devin-cloud` | `devin plugins install --local ./harnesses/devin-cloud` | manifest plus remote `/mcp` |

## Driving it with the installed-package smoke test

Run `scripts/verify.sh drive "$RUN_DIR"` from the main skill. The smoke installs every package whose CLI is available, checks its registration, and runs every local bridge through `list_projects` with the key file. Missing CLIs use their package-only path. The Devin Cloud remote MCP is always driven with a Bearer key.

`package`, `registration`, and `artifact` are evidence levels, not failures. They mean the installer or model path was unavailable while the package and the real Orrery endpoint were still checked. A missing or disconnected MCP server is a hard failure.

Set `ORRERY_SMOKE_PACKAGE_ONLY=all` to avoid touching any optional harness configuration, or pass names such as `antigravity,gemini-cli`. Codex and Claude Code still run their marketplace installs.

## Gotchas

Installation success alone does not establish tool availability. The key-file path is exercised by the smoke. The inline legacy key alias is exercised by `pnpm test`.

The smoke removes the temporary Codex and Claude marketplaces and uninstalls every Antigravity plugin, Devin plugin, and Gemini extension it installed. The package-only path makes no install changes and leaves the user's harness configuration alone.
