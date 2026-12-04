---
name: verify-orrery-integrations
description: Verify installed Orrery integrations against disposable Orrery across Codex, Claude Code, Antigravity, Cursor, Devin, Gemini CLI, and Devin Cloud. Use for manifests, MCP credentials, lifecycle hooks, inbox replies, or a plugin release.
---

# Verify Orrery Integrations

Run from the integrations repo root. Use the installed CLI packages and an isolated Orrery server. The [feature map](features/README.md) tells you which assertions to inspect.

The drive covers every shipped Integration, not only the two marketplaces:

| Integration | Install | MCP | Lifecycle | Inbox |
| --- | --- | --- | --- | --- |
| `codex` | temporary marketplace | native app-server tool call | exec hook trace | app-server wait |
| `claude-code` | temporary marketplace | init reports the plugin server connected | hook trace + run inventory | installed bridge wait |
| `antigravity` | `antigravity plugin install` | prompt tool call, or registration when the provider blocks the model | CLI hook trace, or the hook artifact when blocked | installed bridge wait |
| `cursor` | manifest + plugin directory | manifest / bridge artifact when no CLI login | hook artifact | plugin bridge wait |
| `devin` | `devin plugins install --local` | prompt tool call, or registration when the provider blocks the model | hook artifact; print and ACP modes do not fire plugin hooks | installed bridge wait |
| `gemini-cli` | `gemini extensions install` | `gemini mcp list` reports Connected | CLI hook trace | installed extension bridge wait |
| `devin-cloud` | `devin plugins install --local` | remote Streamable HTTP `/mcp` | explicit `orrery_run_checkin` | remote polled reply |

`pass` means the real installed artifact exercised the behavior. `package` means the CLI was absent or explicitly skipped and the drive validated the package manifest and ran its real hook and MCP commands directly. `registration`, `artifact`, and `explicit` are evidence levels used when a provider quota, account policy, or missing login blocks the model path; the package and the real Orrery endpoint are still verified. A hard failure fails the drive.

You do not need to install every harness. A missing CLI automatically takes the `package` path. Set `ORRERY_SMOKE_PACKAGE_ONLY=all` to force that path for every optional harness, or pass a comma-separated list such as `antigravity,devin,gemini-cli,cursor` to skip only those installers. Codex and Claude Code remain required because their marketplace installs are the baseline.

## Run the full check

```sh
.agents/skills/verify-orrery-integrations/scripts/verify.sh run
```

The full check runs all four stages below in one invocation and cleans up on exit. Capture the printed `RUN_DIR` for evidence.

## Launch

Use a sibling `orrery` checkout with its dependencies installed via `pnpm install`. The launcher reuses its `verify-orrery` scripts. Use Linux, Node 26 for the Orrery server, Bash, Docker, `pnpm`, `openssl`, `curl`, `ss`, and `setsid`.

Install and sign in to the harnesses you want to cover before the drive:

- Codex and Claude Code are required.
- `antigravity`, `devin`, `gemini`, and `cursor-agent` are optional. If one is absent or signed out, the drive validates its package and runs its packaged hook and MCP commands without touching that harness's configuration.
- Devin Cloud needs no CLI: the drive validates its package and drives the remote `/mcp` endpoint directly. The `devin` CLI is used only to verify its installer when present.

```sh
verify=.agents/skills/verify-orrery-integrations/scripts/verify.sh
"$verify" up
```

Pass the Orrery checkout path after `up` if it lives elsewhere. Capture the printed `RUN_DIR`. Launch is ready when it reports that Orrery and Mailpit are seeded. The run owns a Postgres container, an Orrery process, a Mailpit container, an administrator, a project, and a scoped agent key.

## Doctor

```sh
"$verify" doctor "$RUN_DIR"
```

Require the Orrery readiness checks, an authenticated agent with access to the fixture project, a responding Mailpit, and Codex plus Claude Code logins. Review the remaining lines: `ok` means the optional harness CLI is present and signed in where the CLI exposes a status command; `package-only` means the harness is absent or signed out and its package path will be used instead.

## Drive

```sh
"$verify" drive "$RUN_DIR"
```

The helper passes only the disposable key file to every CLI. It runs `pnpm run smoke:installed` against the fixture project, then checks Mailpit. The smoke installs each package through its CLI when available, otherwise validates the package and drives its hook and MCP commands directly, then checks MCP registration, lifecycle reporting, and a real inbox flow through every local bridge and the Devin Cloud remote endpoint. Require a coverage table with no hard errors and an inbox notification for this drive. Provider quota and account policy blocks are reported next to the dimension they blocked; they do not hide a failed install, a disconnected MCP server, or a failed bridge flow.

Run `pnpm test` for manifest and transport regressions, including the inline key alias.

## Evidence

Keep `$RUN_DIR/evidence/versions.txt`, `doctor.log`, `installed.log`, and `notification.json`. They record the build, checked connections, CLI behavior, the coverage matrix, and the notification. Keep the agent key and administrator file outside `evidence/`. The drive uses real installs and real MCP and REST endpoints. The test administrator answers through the inbox API. For browser behavior and manual reply testing, use the Orrery checkout's inbox verification.

## Cleanup

Run cleanup after every drive, including a failed drive.

```sh
"$verify" down "$RUN_DIR"
test -s "$RUN_DIR/evidence/versions.txt"
```

Check that evidence from the attempted drive still exists. Cleanup stops the recorded server and removes the two owned containers and credential files. Keep the evidence directory. The smoke removes the temporary Codex and Claude marketplaces and uninstalls every Antigravity plugin, Devin plugin, and Gemini extension it installed; the `package` path touches no user configuration. Verify with each CLI's list command if a run was interrupted.

## Helpers

`scripts/verify.sh` is the executable entry point for `run`, `up`, `doctor`, `drive`, and `down`. It calls `scripts/fixture.mjs` to seed the REST fixture, check the agent and Mailpit, and export notification evidence. `scripts/smoke-installed.mjs` owns the harness matrix and the installed-bridge inbox flows. Update the [feature map](features/README.md) when release coverage changes. Use `/maintain-verification-skill` to reconcile the map with the shipped behavior.
