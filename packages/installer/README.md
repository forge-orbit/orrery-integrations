# `@forge-orbit/orrery-integrations`

Interactive installer for Orrery Integrations. It detects installed Harnesses,
installs the selected Orrery Integration through each Harness's native CLI,
installs the canonical `orrery-workflow` skill to `~/.agents/skills/orrery-workflow`
with symlinks in each selected Harness's skills directory, writes an ADR 0001
Credential Source, and verifies `/mcp` connectivity.

The installer is the only package in this repository with a runtime dependency
(`@clack/prompts`). Every installed Integration remains zero-dependency on
Node 22+, and root `pnpm test` still runs with no `node_modules`.

## Quick start

```sh
npx @forge-orbit/orrery-integrations
# or:
npx --package @forge-orbit/orrery-integrations orrery-install
```

The TUI pre-selects every Harness it detects on `PATH`, then lets you choose
Harnesses, reuse or enter `ORRERY_URL` plus a masked API key, and runs each
native install. Once configured, re-running the TUI opens an action menu to
**add Harnesses**, **remove Harnesses**, **change your Orrery URL or API key**,
or **check status & verify `/mcp`**. It prints per-Harness follow-up steps and
warns when ambient `ORRERY_*` variables override `config.json`.

## Manage Harnesses, URL, and API key

```sh
# Add or remove Harnesses:
npx @forge-orbit/orrery-integrations add claude-code hermes
npx @forge-orbit/orrery-integrations remove hermes codex

# Change only the Orrery server URL (preserves existing agent.key and verifies /mcp):
npx @forge-orbit/orrery-integrations set-url https://new-orrery.example.com

# Rotate only the API key (preserves existing URL in config.json):
npx @forge-orbit/orrery-integrations config --key-env ORRERY_API_KEY

# Interactive URL / API key editor or status check:
npx @forge-orbit/orrery-integrations config
```

## Non-interactive

```sh
# Every detected Harness, key from an environment variable:
npx @forge-orbit/orrery-integrations \
  --all-detected \
  --url https://orrery.example.com \
  --key-env ORRERY_API_KEY \
  --yes

# Explicit Harnesses with a key on stdin:
printf '%s\n' "$ORRERY_API_KEY" | npx @forge-orbit/orrery-integrations \
  --harness claude-code,codex \
  --url https://orrery.example.com \
  --key-stdin \
  --yes

# Inspect without changing anything:
npx @forge-orbit/orrery-integrations --list
npx @forge-orbit/orrery-integrations --list --json
npx @forge-orbit/orrery-integrations --harness pi --dry-run
```

Raw `--key <secret>` is intentionally unsupported: a secret on argv leaks into
`ps` output and shell history. Use `--key-stdin`, `--key-env`, or `--key-file`.

## Flags

| Flag | Meaning |
| --- | --- |
| `--harness <list>` | Comma-separated or repeatable IDs: `claude-code`, `codex`, `cursor`, `devin`, `devin-cloud`, `gemini-cli`, `antigravity`, `pi`, `opencode`, `hermes`. |
| `--all-detected` | Select every Harness detected on `PATH`. |
| `--url <url>` | Orrery base URL. Reverse-proxy subpaths are preserved. |
| `--key-file <path>` | Reuse an existing key file; the installer verifies readability but never prints its contents. |
| `--key-env <VAR>` | Read the key from an environment variable, then write a `0600` key file. |
| `--key-stdin` | Read the key from stdin, then write a `0600` key file. |
| `--config-file <path>` | Override the ADR 0001 `config.json` path. |
| `--source <bundled\|remote>` | Use a staged/checked-out bundle or each Harness's native remote package. |
| `--verify` / `--no-verify` | Verify `/mcp` after setup (default: verify). |
| `--dry-run` | Print planned file writes and install commands; mutate nothing. |
| `--yes` | Skip the interactive confirmation. |
| `--list` | Show detected Harnesses and credential status. |
| `--json` | Emit secret-free machine-readable output; requires `--list`, `--harness`, or `--all-detected`. |
| `--help`, `--version` | Usage or installed version. |

## Credentials

The installer writes the standard local Credential Source:

```text
~/.config/orrery/config.json   # { "version": 1, "url", "apiKeyFile" }
~/.config/orrery/agent.key     # 0600, or %APPDATA%\orrery on Windows
```

`ORRERY_CONFIG_FILE`, `$XDG_CONFIG_HOME`, and `%APPDATA%\orrery` are honoured
exactly as ADR 0001 specifies. Raw keys are never written inside `config.json`
and never appear in stdout, stderr, or `--json` output.

If any `ORRERY_URL`, `ORRERY_API_KEY`, `ORRERY_AGENT_KEY`,
`ORRERY_API_KEY_FILE`, or `ORRERY_AGENT_KEY_FILE` variable is non-empty, the
installer warns that the environment Credential Source overrides `config.json`.
It never combines the two sources.

## Integration installs

| Harness | Native install |
| --- | --- |
| Claude Code | `claude plugin marketplace add forge-orbit/orrery-integrations` then `claude plugin install orrery@forge-orbit` |
| Codex CLI | `codex plugin marketplace add forge-orbit/orrery-integrations` then `codex plugin add orrery@forge-orbit` |
| Cursor | Manual Customize/Marketplace install of `forge-orbit/orrery-integrations` → `orrery@forge-orbit` |
| Devin | `devin plugins install --local <bundle>` or the repository subdirectory |
| Devin Cloud | Repository subdirectory or the Customize Connect sheet for `${ORRERY_URL}/mcp` |
| Gemini CLI | `gemini extensions install <bundle> --consent --skip-settings` |
| Antigravity | `agy plugin install <bundle>` |
| Pi | `pi install <bundle>` or `npm:@forge-orbit/pi-orrery` |
| OpenCode V2 | Add `<bundle>` to the `plugins` array in `opencode.json`, or use `opencode plugin add @forge-orbit/opencode-orrery` |
| Hermes | `hermes plugins install forge-orbit/orrery-integrations/harnesses/hermes --enable --yes-deps` (remove: `hermes plugins remove orrery`) |

Cursor has no supported non-interactive plugin install, so the installer
surfaces the exact Marketplace steps instead of editing Cursor internals.
OpenCode's local directory install uses the documented `opencode.json`
`plugins` entry rather than a CLI form it does not support.

## Workflow skill symlinks

When installing local Harnesses, the installer writes the canonical
`orrery-workflow` skill to `~/.agents/skills/orrery-workflow/SKILL.md`
(`%USERPROFILE%\.agents\skills\orrery-workflow\SKILL.md` on Windows) and
creates a symlink (relative symlink on POSIX, directory junction on Windows) in
each installed Harness's global skills folder:

| Harness | Symlink path |
| --- | --- |
| Claude Code | `~/.claude/skills/orrery-workflow` (or `$CLAUDE_CONFIG_DIR/skills/orrery-workflow`) |
| Codex CLI | `~/.codex/skills/orrery-workflow` (or `$CODEX_HOME/skills/orrery-workflow`) |
| Cursor | `~/.cursor/skills/orrery-workflow` |
| Devin | `~/.config/devin/skills/orrery-workflow` (`%APPDATA%\devin\skills\orrery-workflow` on Windows) |
| Gemini CLI | `~/.gemini/skills/orrery-workflow` |
| Antigravity | `~/.gemini/config/skills/orrery-workflow` |
| Pi | `~/.pi/agent/skills/orrery-workflow` (or `$PI_CODING_AGENT_DIR/skills/orrery-workflow`) |
| OpenCode V2 | `~/.config/opencode/skills/orrery-workflow` (`%APPDATA%\opencode\skills\orrery-workflow` on Windows) |
| Hermes | `~/.hermes/skills/orrery-workflow` (or `$HERMES_HOME/skills/orrery-workflow`) |

Existing non-symlink skill directories are left untouched with a warning. Running
`remove` deletes only Orrery-owned symlinks and cleans up
`~/.agents/skills/orrery-workflow` once no Harness symlinks remain.

## How it fits the monorepo

- `src/shared/{credentials,inbox-wait,hook-runtime}.mjs` are copied verbatim
  from the repository's `shared/` core by `pnpm sync:shared`. The installer
  reuses the canonical resolver, `/mcp` caller, and redaction helper.
- `@clack/prompts` is loaded lazily only for a real interactive terminal. In a
  zero-install checkout or non-TTY run, a `node:readline/promises` fallback is
  used.
- `npm pack` / `npm publish` run `prepack`, which stages each Integration
  directly into `bundles/<id>/` with `node ../../scripts/package-release.mjs
  --out ./bundles --bundles-only`. `bundles/` is gitignored.
- Root `pnpm test` includes `packages/*/src/**/*.test.mjs` and needs no install.

## Development

```sh
pnpm test
pnpm package:installer   # stage packages/installer/bundles/
npm pack --dry-run        # from packages/installer after staging
```

MIT — see the [repository license](https://github.com/forge-orbit/orrery-integrations/blob/main/LICENSE).
