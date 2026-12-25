# Orrery Integrations

Installable bundles that connect AI coding harnesses to [Orrery](https://github.com/forge-orbit/orrery) — self-hosted project management for teams of humans and AI agents.

Every **Bridge Integration** translates a **Harness**'s native lifecycle events onto Orrery's language-neutral `orrery.run.hook.v1` contract (`POST /api/runs/hook`) and connects the Harness to Orrery's static `/mcp` endpoint through a bundled stdio proxy. Wave 2 and Wave 3 **In-Process Integrations** (`Pi`, `OpenCode V2`, `Hermes`) load directly inside the Harness's native runtime, registering remote Streamable HTTP `/mcp` and a native `orrery_wait_for_input` tool with zero external runtime dependencies.

## Quick Install

Install and configure Orrery for your AI coding Harnesses with one command (requires Node.js 22+):

```sh
npx @forge-orbit/orrery-integrations
```

The interactive TUI detects installed Harnesses on `PATH`, installs the selected Orrery Integrations through each Harness's native CLI, installs `orrery-workflow` into `~/.agents/skills/orrery-workflow` with symlinks in each selected Harness's skills directory, writes `~/.config/orrery/config.json` plus a `0600` `agent.key` (`%APPDATA%\orrery` on Windows), and verifies `/mcp` connectivity. It never prints a raw key and warns if ambient `ORRERY_*` variables override `config.json`.

You can also add/remove Integrations, change your Orrery server URL, or rotate your API key directly from the CLI (or via the interactive TUI action menu once configured):

```sh
npx @forge-orbit/orrery-integrations add claude-code hermes
npx @forge-orbit/orrery-integrations remove hermes codex
npx @forge-orbit/orrery-integrations set-url https://new-orrery.example.com
npx @forge-orbit/orrery-integrations config --key-env ORRERY_API_KEY
npx @forge-orbit/orrery-integrations --list
npx @forge-orbit/orrery-integrations --harness claude-code,codex --dry-run

npx @forge-orbit/orrery-integrations \
  --all-detected \
  --url https://orrery.example.com \
  --key-env ORRERY_API_KEY \
  --yes

printf '%s\n' "$ORRERY_API_KEY" | npx @forge-orbit/orrery-integrations \
  --harness claude-code,codex \
  --url https://orrery.example.com \
  --key-stdin \
  --yes
```

Raw `--key <secret>` is intentionally unsupported because it leaks into `ps` and shell history; use `--key-stdin`, `--key-env`, or `--key-file`. See [`packages/installer/README.md`](packages/installer/README.md) for every flag and per-Harness command.

## Supported Harnesses

| Harness | Integration | Status | Distribution | Directory |
| --- | --- | --- | --- | --- |
| **Claude Code** | Bridge Integration | Ready | Claude Code plugin marketplace | [`harnesses/claude-code/`](harnesses/claude-code/) |
| **Codex CLI** | Bridge Integration | Ready | Codex repo/local plugin marketplace | [`harnesses/codex/`](harnesses/codex/) |
| **Cursor (Grok Build)** | Bridge Integration | Ready | Cursor (Grok Build) marketplace | [`harnesses/cursor/`](harnesses/cursor/) |
| **Devin CLI & Desktop (Windsurf)** | Bridge Integration | Ready | Devin Customize / repository install | [`harnesses/devin/`](harnesses/devin/) |
| **Gemini CLI** | Bridge Integration | Ready | Gemini CLI extension (clone or release archive) | [`harnesses/gemini-cli/`](harnesses/gemini-cli/) |
| **Google Antigravity** | Bridge Integration | Ready | Antigravity plugin | [`harnesses/antigravity/`](harnesses/antigravity/) |
| **Devin Cloud** | Cloud MCP Integration | Ready | Devin Customize remote MCP + skill | [`harnesses/devin-cloud/`](harnesses/devin-cloud/) |
| **Pi** | In-Process Integration | Ready | npm (`@forge-orbit/pi-orrery`) / `pi install` | [`harnesses/pi/`](harnesses/pi/) |
| **OpenCode (V2)** | In-Process Integration | Ready | npm (`@forge-orbit/opencode-orrery`) / `opencode plugin add` | [`harnesses/opencode/`](harnesses/opencode/) |
| **Hermes Agent** | In-Process Integration | Ready | Git subdirectory install / PyPI entry point | [`harnesses/hermes/`](harnesses/hermes/) |

All six Bridge Integrations and the Pi/OpenCode In-Process Integrations require Node.js 22+ on the machine running the Harness and have zero external runtime npm dependencies (Pi and OpenCode consume host-provided `peerDependencies`). Hermes requires Python 3.10+ and uses only the standard library. Devin Cloud is a remote `/mcp` connection and installs nothing locally.

## Credentials & Prerequisites

`npx @forge-orbit/orrery-integrations` writes the recommended local `config.json` Credential Source for you automatically. If you are installing manually or running in CI/containers:

1. Create an agent identity in your Orrery instance and issue a workspace-scoped API key.
2. Provide a **Credential Source**. Every Integration resolves connection details from exactly one source: the process environment or a local Orrery config file. Values from the two are **never mixed**.

### Local `config.json` Credential Source (Recommended)

Create one config file and one restricted key file for all local CLI and GUI Harnesses. This is the recommended default because it avoids putting a raw secret in shell profiles, shell history, or per-tool environment settings, and it works for desktop apps that never inherit your shell profile.

```sh
mkdir -p ~/.config/orrery
umask 077
printf '%s\n' 'orr_ak_...' > ~/.config/orrery/agent.key
chmod 600 ~/.config/orrery/agent.key
cat > ~/.config/orrery/config.json <<'JSON'
{
  "version": 1,
  "url": "https://orrery.example.com",
  "apiKeyFile": "agent.key"
}
JSON
```

When no Orrery environment variable is set, the Integration resolves exactly one config path by precedence and uses only that path:

1. `ORRERY_CONFIG_FILE` (explicit override)
2. `$XDG_CONFIG_HOME/orrery/config.json` (when `XDG_CONFIG_HOME` is set)
3. On Windows: `%APPDATA%\orrery\config.json`
4. On POSIX: `~/.config/orrery/config.json`

A configured higher-precedence path is authoritative: when `ORRERY_CONFIG_FILE` (or `XDG_CONFIG_HOME`) is set, a missing file there is an error and the Integration does not fall through to a lower-precedence location.

- `version` must be `1`, and `url` must be an `http:` or `https:` base URL with no embedded user info, query, or hash. Reverse-proxy subpaths are preserved.
- `apiKeyFile` is required. A relative path resolves against the config file's directory; a leading `~/` expands to your home directory.
- Raw inline keys inside `config.json` are rejected. Keep the secret in a separate restricted file (`0600` where the platform supports it).
- There is **no implicit `localhost` default**. Unconfigured lifecycle hooks are silent exit-`0` no-ops; an unconfigured MCP transport returns an actionable error.

This source matters most on desktop GUI Harnesses — Cursor, Devin Desktop, and the Antigravity App/IDE — which frequently launch without inheriting shell profile exports.

### Environment-variable Credential Source (CI, overrides & Harness-native remote MCP)

Use environment variables when the Credential Source must be supplied per process instead of from disk:

- **CI and ephemeral containers**, where no user config file exists.
- **Temporary overrides** to a dev/staging server or a separate agent identity without editing production `config.json`.
- **Harness-native remote MCP configurations** that interpolate environment variables directly, such as Hermes's `mcp_servers.orrery` resolving `~/.hermes/.env` and Devin Cloud's Connect-sheet placeholders.

```sh
export ORRERY_URL="https://orrery.example.com"
export ORRERY_API_KEY="orr_ak_..."
# or point to a local secret file:
# export ORRERY_API_KEY_FILE="$HOME/.config/orrery/agent.key"
```

If **any** of `ORRERY_URL`, `ORRERY_API_KEY`, `ORRERY_AGENT_KEY`, `ORRERY_API_KEY_FILE`, or `ORRERY_AGENT_KEY_FILE` is non-empty, the Integration reads from the environment only and ignores `config.json`. A partial environment (for example, only `ORRERY_URL`) is an error, never a request to borrow the missing value from disk. This strict non-mixing rule makes a temporary override safe: it can never accidentally combine a staging URL with the production key from `config.json`.

Gemini CLI's extension manifest handles its environment sanitizer in two layers: `settings` allowlists the four canonical credential variables (`ORRERY_URL`, `ORRERY_API_KEY`, `ORRERY_API_KEY_FILE`, `ORRERY_CONFIG_FILE`) for lifecycle hooks, while `mcpServers.orrery.env` forwards all credential variables — including the `ORRERY_AGENT_KEY` aliases, `XDG_CONFIG_HOME`, and `APPDATA` — to the MCP transport.

## Manual per-Harness Install

Prefer the [interactive installer](#quick-install) above for automatic detection and credential setup. Each Harness also ships its own README with full manual setup, environment forwarding, and troubleshooting details.

### Claude Code

```text
/plugin marketplace add forge-orbit/orrery-integrations
/plugin install orrery@forge-orbit
```

See [`harnesses/claude-code/README.md`](harnesses/claude-code/README.md).

### Codex CLI

```sh
codex plugin marketplace add forge-orbit/orrery-integrations
codex plugin add orrery@forge-orbit
```

Open `/hooks` in Codex to review and trust the installed lifecycle hooks.

> **Note:** OpenAI restricts plugins containing lifecycle hooks from the public cloud directory, so the Codex plugin is installed from this repository or a local clone.

See [`harnesses/codex/README.md`](harnesses/codex/README.md).

### Cursor (Grok Build)

Add `forge-orbit/orrery-integrations` from **Customize → Plugins** (or the [Grok Build Marketplace](https://cursor.com/marketplace)), then install `orrery@forge-orbit`. Review and trust the plugin's lifecycle hooks when prompted.

See [`harnesses/cursor/README.md`](harnesses/cursor/README.md).

### Devin CLI & Devin Desktop

```sh
devin plugins install forge-orbit/orrery-integrations#harnesses/devin
# or link a local checkout:
devin plugins install --local ./harnesses/devin
```

Allowlist Orrery's MCP tools (`mcp__orrery__*`) in your Devin `permissions` config, then run `/hooks` to review and trust the lifecycle hooks.

See [`harnesses/devin/README.md`](harnesses/devin/README.md).

### Gemini CLI

```sh
gemini extensions install ./harnesses/gemini-cli   # from a local clone
gemini extensions config orrery
```

`gemini extensions install` does not accept a subdirectory of a Git URL. Use a clone, a release archive, or a mirror repository with `gemini-extension.json` at its root.

See [`harnesses/gemini-cli/README.md`](harnesses/gemini-cli/README.md).

### Google Antigravity

```sh
agy plugin validate --strict ./harnesses/antigravity
agy plugin install ./harnesses/antigravity
agy plugin list
```

Antigravity also installs directly from a repository root, so a standalone release bundle works without the rest of this monorepo.

See [`harnesses/antigravity/README.md`](harnesses/antigravity/README.md).

### Devin Cloud

In [Devin Customize](https://app.devin.ai/customize) → **Plugins** → **Add plugin → From repository**, enter `forge-orbit/orrery-integrations` with subdirectory `harnesses/devin-cloud`. Then fill in the `ORRERY_URL` and `ORRERY_TOKEN` placeholders on the plugin's **Connect** sheet. Alternatively:

```sh
devin plugins install forge-orbit/orrery-integrations#harnesses/devin-cloud
```

Devin Cloud has no local hooks or stdio proxy; the bundled `orrery-workflow` skill teaches the session to use explicit run check-in tools.

See [`harnesses/devin-cloud/README.md`](harnesses/devin-cloud/README.md).

### Pi (`@forge-orbit/pi-orrery`)

```sh
pi install npm:@forge-orbit/pi-orrery
# or from a local checkout:
pi install ./harnesses/pi
```

Use a global install (without `-l`) so Project Trust does not block the package across repositories. The In-Process Integration reports lifecycle events fire-and-forget (with a bounded flush on `session_shutdown`), registers Orrery's remote `/mcp` endpoint with `exposure: "direct"`, and exposes native `orrery_wait_for_input`.

See [`harnesses/pi/README.md`](harnesses/pi/README.md).

### OpenCode V2 (`@forge-orbit/opencode-orrery`)

```sh
opencode plugin add @forge-orbit/opencode-orrery
# or reference ./harnesses/opencode in opencode.json
```

The In-Process Integration subscribes non-blockingly to OpenCode V2's session event stream (with multi-location deduplication and full parent/child subagent correlation), registers Orrery's Streamable HTTP `/mcp` server (`oauth: false`, `codemode: false`), and exposes native `orrery_wait_for_input`. In addition to environment and `config.json` Credential Sources, OpenCode also supports per-plugin `options` in `opencode.json` (`{env:...}` / `{file:...}`) under the same strict non-mixing rules.

See [`harnesses/opencode/README.md`](harnesses/opencode/README.md).

### Hermes Agent

```sh
hermes plugins install forge-orbit/orrery-integrations/harnesses/hermes --enable --yes-deps
hermes orrery setup
```

Hermes plugins are global/profile-scoped under `~/.hermes/plugins/` and disabled until enabled. The In-Process Integration reports lifecycle events on a bounded background queue, exposes native `orrery_wait_for_input`, and registers all session/subagent observer hooks except the fail-closed `pre_tool_call`. `hermes orrery setup` adds the secret-free `mcp_servers.orrery` Streamable HTTP block to `~/.hermes/config.yaml`; `--dry-run` previews it. Requires Python 3.10+ and no third-party packages. Validate with `hermes plugins validate ./harnesses/hermes` and `hermes plugins doctor ./harnesses/hermes`.

See [`harnesses/hermes/README.md`](harnesses/hermes/README.md).

## Workflow skill & inbox replies

Every Integration ships an `orrery-workflow` skill (`skills/orrery-workflow/SKILL.md`) that teaches the agent how to orient with `list_knowledge` (`q`, `tag`/`tags`), claim issues, report progress via `update_issue` and `report_progress` (full `planSteps` snapshot with `stopRequested`/`stopRequestedAt`/`stopReason` checks), save knowledge with `create_knowledge`/`update_knowledge` (`tags`), wait for human decisions (using `responseDeadlineAt`, never a hardcoded 1-hour deadline), and close out sessions cleanly with `stop_session` (Devin Cloud ships a cloud-specific variant that uses explicit `orrery_run_checkin` and `list_issue_questions` polling).

Structured `planSteps` forwarding is **skill-guided across all ten Integrations** (never hook-automated), because lifecycle hooks enforce an allowlisted-metadata-only privacy boundary and never read or forward tool inputs, prompts, or transcripts — and none of the Harnesses expose a dedicated allowlisted plan/todo hook event. On the six Bridge Integrations, `scripts/mcp-stdio.mjs` also augments `report_progress` in `tools/list` with the `planSteps` schema, status mapping, ACP fencing note (`plan_steps_source = 'mcp'`), and stop-request reminder.

Key Orrery V2 contracts reflected in the skills: no `/v1` API prefix (claim renewal is `POST /api/issues/{issueId}/work-sessions/renew`), configurable `questionDeadlineMinutes` (`5..10080`, default `60`) surfaced on `responseDeadlineAt`, 8-character `XXXX-XXXX` device enrollment `UserCode`, Review send-back moving atomically to `todo` (never `in_progress`), and no session pause/resume, push notifications, or CI auto-accept.

When you install local Harnesses through `npx @forge-orbit/orrery-integrations`, the installer also writes the canonical skill to `~/.agents/skills/orrery-workflow/SKILL.md` (`%USERPROFILE%\.agents\skills\orrery-workflow\SKILL.md` on Windows) and creates a symlink in each selected Harness's global skills directory (relative symlink on POSIX, directory junction on Windows; existing non-symlink folders are left untouched). Running `npx @forge-orbit/orrery-integrations remove <harness>` removes only Orrery-owned symlinks and cleans up `~/.agents/skills/orrery-workflow` once no Harness symlinks remain. See [`packages/installer/README.md`](packages/installer/README.md#workflow-skill-symlinks) for the full path table.

When a claimed issue needs a human decision on a local Harness, the agent calls `ask_for_input` and then `orrery_wait_for_input`. The installed Integration waits for the inbox response and renews the matching claim when needed. Each wait lasts up to 20 seconds under normal network conditions. If the question is still open, the Harness can call again in the same turn. Keep the Harness running while waiting; if you exit it, resume the conversation to continue.

## Privacy & Failure Behaviour

- **Allowlisted metadata only:** Hooks report only lifecycle event names, session/subagent IDs, timestamps, and optional model/version strings. Private transcripts, prompts, tool inputs, and tool outputs are never read or transmitted.
- **Non-blocking:** Hooks abort quickly, swallow network and timeout errors, and always exit `0`, so an unreachable Orrery instance never interrupts a coding session or blocks tool execution.
- **Explicit per-Harness stdout contracts:** Hook configuration declares one deterministic `--stdout=<mode>` so fail-closed Harnesses always receive valid JSON, even on empty or malformed stdin:
  - `--stdout=none` — Claude Code, Codex CLI, and Devin print nothing.
  - `--stdout=empty-json` — Gemini CLI, Cursor's non-permission events, and Antigravity's non-permission events print `{}`.
  - `--stdout=permission-allow` — Cursor `preToolUse` / `subagentStart` print `{"permission":"allow"}`.
  - `--stdout=decision-allow` — Antigravity `PreToolUse` prints `{"decision":"allow"}`.
- **Redacted diagnostics:** When debug or trace logging is enabled, credential-shaped strings are redacted from stderr and trace output.

## Development

Requires Node.js 22+. The root suite and every Integration run with zero external runtime dependencies; only the publishable installer package declares `@clack/prompts`, and it loads that package lazily for a real TTY.

```sh
pnpm test        # or: npm test
```

The installer lives in [`packages/installer/`](packages/installer/). Its tests run under the same zero-install root suite (`packages/*/src/**/*.test.mjs`) with an injected prompt adapter, so no `node_modules` is required. Stage the ten clean standalone bundles it ships:

```sh
pnpm package:installer
# equivalent to:
node scripts/package-release.mjs --out packages/installer/bundles --bundles-only
```

`packages/installer/bundles/` is gitignored and regenerated by `prepack`.

The Hermes Python In-Process Integration has its own isolated, zero-dependency suite:

```sh
python3 -m unittest discover -s harnesses/hermes/tests -p 'test_*.py' -v
```

The Bridge and In-Process Integrations share canonical runtime modules in `shared/` (`credentials.mjs`, `inbox-wait.mjs`, `mcp-stdio.mjs`, `hook-runtime.mjs`; JS In-Process Integrations receive the three modules they import) and the canonical local workflow skill in `shared/skills/orrery-workflow/SKILL.md`. Hermes ships its own standard-library Python runtime and never receives JS copies, while receiving the language-neutral `orrery-workflow` skill; Devin Cloud keeps its own cloud-specific `orrery-workflow` skill. Each Integration carries verbatim copies because marketplaces install a single Harness directory standalone. Edit `shared/`, then sync every copy:

```sh
pnpm sync:shared
```

`pnpm test` enforces byte-for-byte parity, so a stale copy fails CI.

Build clean standalone release bundles and deterministic archives:

```sh
pnpm run package:release
# or: node scripts/package-release.mjs --out /tmp/orrery-release
```

The packager refuses to run while any bundled shared runtime has drifted, including the installer's `src/shared/` copy. It writes:

- `dist/release/bundles/<id>/` — self-contained per-Integration directories, with tests and monorepo scaffolding excluded and executable mode bits preserved.
- `dist/release/archives/orrery-<id>-v<version>.tar.gz` — deterministic POSIX USTAR archives whose root is the bundle contents, ready for Marketplace submission or root-manifest installers such as Gemini CLI and Antigravity.
- `dist/release/SHA256SUMS` — SHA-256 digests for every archive.

Pass `--bundles-only` to stage each Integration directly into `<out>/<id>/` without archives or `SHA256SUMS`; the installer package uses that mode for `prepack` with `--out ./bundles`.

`dist/` is gitignored. The packager uses only `node:zlib` and `node:crypto`, so it does not shell out to `tar` or `zip`.

Verify the inbox wait and claim-lease fence across every bundled bridge:

```sh
node .agents/skills/verify-inbox-claim/scripts/check.mjs
```

The checker requires 432 traces per Bridge Integration, per synced `shared/inbox-wait.mjs` (including every JS In-Process copy), and per Python `harnesses/hermes/wait_tool.py`. The full test suite runs the same packaged MCP and lifecycle-hook contracts against loopback mock Orrery servers, with no network access or package install step.

Run the fresh-install smoke test before releasing. It needs the Codex and Claude Code CLIs signed in, a disposable Orrery instance with a scoped agent key file, and a file containing the test human's `email` and `password` as JSON. The command installs each checkout package through its own CLI when available, drives real MCP and inbox calls across Codex, Claude Code, Antigravity, Cursor, Devin, Gemini CLI, and Devin Cloud, checks lifecycle reporting, and removes the temporary installs. You do not need the optional harness CLIs installed: a missing CLI takes a package-only path that validates its manifest and runs its packaged hook and MCP commands against the disposable server. Set `ORRERY_SMOKE_PACKAGE_ONLY=all` to force that path for every optional harness.

```sh
export ORRERY_URL=http://localhost:PORT
export ORRERY_API_KEY_FILE=/path/to/scoped-agent.key
export ORRERY_SMOKE_HUMAN_FILE=/path/to/disposable/human.json
pnpm run smoke:installed WORKSPACE_ID PROJECT_ID
```

The `Installed-package coverage` table records each dimension as `pass`, `package`, `registration`, `artifact`, or `explicit`. `package` means the CLI was absent or skipped and the packaged hook/MCP commands were exercised directly. The other non-`pass` levels are used when a provider quota, account policy, or missing login blocks the model path; they are not install failures.

### Releasing

Pushing a semver tag (`vX.Y.Z`) matching `package.json`, `packages/installer/package.json`, `harnesses/opencode/package.json`, and `harnesses/pi/package.json` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which verifies the Node 22, Python 3.12, and inbox-claim suites, publishes `@forge-orbit/orrery-integrations`, `@forge-orbit/opencode-orrery`, and `@forge-orbit/pi-orrery` to npmjs via OIDC Trusted Publishing with `--provenance`, and creates a GitHub Release with all ten `.tar.gz` archives and `SHA256SUMS`.

## License

MIT — see [`LICENSE`](LICENSE).
