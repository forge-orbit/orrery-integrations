# Harness Plugin, Lifecycle Hook, and MCP API Research

_Researched: 2026-12-04 — Primary sources only (official docs, upstream GitHub repos, and specs)._

This document evaluates eight target AI coding harnesses against `orrery-integrations`'s two integration contracts:

1. **Lifecycle Reporting (`orrery.run.hook.v1`)**: Non-blocking `POST /api/runs/hook` emitting `run_started`, `run_heartbeat`, `run_ended`, `child_started`, and `child_ended` with `runKey: { harness, nativeSessionId }`, optional `model`, `harnessVersion`, `agentId`, and `agentType`, reading allowlisted metadata only (never transcripts, prompts, or tool outputs).
2. **MCP & Inbox Wait (`/mcp` + `orrery_wait_for_input`)**: Connecting the harness to Orrery's Streamable HTTP `/mcp` endpoint with Bearer token auth and exposing `orrery_wait_for_input` (up to 20s wait + active claim lease renewal, callable repeatedly in a turn).

---

## Executive Summary & Comparison Matrix

> **Key 2026 ecosystem consolidations verified directly from primary sources:**
> - **Windsurf → Devin Desktop / Devin Local**: `docs.windsurf.com/windsurf/cascade/hooks` and `.../mcp` permanently redirect (`HTTP 308`) to `docs.devin.ai/desktop/devin-local/customizations`. Devin Local shares its harness, plugin format, hooks, and MCP config with **Devin CLI** (and imports legacy `.windsurf/` files automatically). One Devin Local/CLI plugin covers both **Devin CLI** and **Windsurf / Devin Desktop**.
> - **Cursor → Grok Build**: `cursor.com/docs/...` redirects to `docs.grok.com/build/...`, preserving `.cursor-plugin/plugin.json`, `.cursor-plugin/marketplace.json`, `.cursor/hooks.json`, `.cursor/mcp.json`, and `cursor.com/marketplace`.
> - **OpenCode V2**: `anomalyco/opencode` (`@opencode/plugin` v2.4.4) replaced the V1 `@opencode-ai/plugin` API with `Plugin.define({ id, setup })` and moved MCP configuration under `mcp.servers`.
> - **Pi**: `badlogic/pi-mono` moved to `earendil-works/pi` (`@earendil-works/pi-coding-agent` v1.8) and now ships first-class built-in MCP support (`builtin:mcp`, stdio + Streamable HTTP).

| Harness | Runtime / Model | Distribution | Native Hooks → `orrery.run.hook.v1` | Subagents (`child_*`) | `model` / `version` in Hooks | MCP + `orrery_wait_for_input` | Reuses `mcp-stdio.mjs`? | Effort |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Cursor / Grok Build** | Command hooks (stdin/stdout JSON) | `.cursor-plugin/marketplace.json` in this repo + `cursor.com/marketplace` | `sessionStart`, `sessionEnd`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `stop` | **Yes** (`subagentStart`, `subagentStop`) | **Yes** (`model`, `model_id`, `cursor_version`) | `mcp.json` (`${CURSOR_PLUGIN_ROOT}`), stdio + Streamable HTTP | **Yes** | **Low** |
| **Devin CLI & Desktop (Windsurf)** | Command hooks (stdin/stdout JSON) | `.devin-plugin/plugin.json` (subdir install `owner/repo#subdir` + `devin-marketplace`) | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd` | No (`run_subagent` tool only) | No | `.mcp.json` (`${PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}`), stdio + Streamable HTTP | **Yes** | **Low** |
| **Devin Cloud** | Cloud VM hooks (beta) / REST v3 polling | `.devin-plugin/plugin.json` (`platforms: ["cloud"]`) / Web UI | Partial — **no `SessionEnd`**, no outbound session webhooks | No | No | Streamable HTTP `/mcp` + `${ORRERY_TOKEN}` Connect sheet (`orrery_run_checkin`) | Optional (prefer remote HTTP + Skill) | **Low** (MCP+Skill) |
| **Gemini CLI** | Command hooks (stdin/stdout JSON) | `gemini-extension.json` + `hooks/hooks.json` (`gemini extensions install`) | `SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `SessionEnd` | No | `model` on `BeforeModel` only; no version | `gemini-extension.json` `mcpServers` (`${extensionPath}`, 600s timeout) | **Yes** | **Low** |
| **Google Antigravity** | Command hooks (stdin/stdout JSON) | `plugin.json` / `.antigravity-plugin/plugin.json` (`agy plugin install` + Marketplace) | `SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse`, `Stop` (no `SessionEnd`) | No | `modelName` yes; no version | `mcp_config.json` (`${PLUGIN_ROOT}`, 180s timeout, `eager: true`) | **Yes** | **Low–Med** |
| **Pi** | In-process TS/JS (`jiti`, Node ≥22.19) | npm / Git / local (`pi install`) + `pi.dev/packages` | `session_start`, `agent_start`, `turn_start`, `tool_execution_start`, `agent_settled`, `session_shutdown` | No (Pi omits built-in subagents) | **Yes** (`ctx.model`, `VERSION`) | `pi.registerMcpServer()` (HTTP, 60s timeout) + native `pi.registerTool()` (no timeout) | No (native tool is cleaner) | **Low** |
| **OpenCode (V2)** | In-process TS/JS (`@opencode/plugin`) | npm / Git / local (`opencode plugin add`) | Non-blocking `ctx.event.subscribe()` (`session.created`, `session.execution.*`, `session.step.started`) | **Yes** (child sessions with `parentID` + `agent`) | **Yes** (`model`, `ctx.app.version`) | `ctx.mcp.transform()` (HTTP, 12h timeout) + native `ctx.tool.transform()` (no timeout) | No (native tool is cleaner) | **Low–Med** |
| **Hermes Agent** | In-process Python (`plugin.yaml` + `register(ctx)`) | Git subdir / catalog / pip (`hermes plugins install`) + `hermes://` link | `on_session_open`, `on_session_start`, `pre_llm_call`, `post_tool_call`, `on_session_end`, `on_session_finalize` | **Yes** (`subagent_start`, `subagent_stop`) | `model` yes; version via Python pkg | Native `ctx.register_tool()` + `mcp_servers` (HTTP/stdio, 300s timeout) or Portable Agent Plugin `mcp.json` | No (Python native tool or Portable `mcp.json`) | **Medium** |

---

## Cross-Cutting Architectural Findings

1. **Two clean adapter families**:
   - **Stdio Bridge + Command Hooks (Node 22+, zero dependencies)** — mirrors `harnesses/claude-code` and `harnesses/codex` and directly reuses `scripts/mcp-stdio.mjs`: **Cursor / Grok Build**, **Devin CLI & Desktop (Windsurf)**, **Gemini CLI**, and **Google Antigravity**.
   - **In-process SDK Plugins** — register Orrery's Streamable HTTP `/mcp` server and implement `orrery_wait_for_input` directly as a native plugin tool (eliminating the stdio subprocess): **OpenCode** (TS/JS), **Pi** (TS/JS), and **Hermes** (Python).
2. **Shared credential config fallback (`~/.config/orrery/config.json`) is critical across new harnesses**:
   - Desktop GUI apps (**Cursor / Grok Build**, **Devin Desktop / Windsurf**, **Antigravity App & IDE**) frequently do not inherit shell profile exports (`ORRERY_URL`, `ORRERY_API_KEY`).
   - **Gemini CLI** actively redacts `*KEY*`, `*TOKEN*`, and `*SECRET*` from extension and MCP subprocess environments unless explicitly allowlisted in `gemini-extension.json` `settings` / `env`.
   - **Hermes** strips ambient env vars for portable MCP servers unless explicitly forwarded (`"NAME": "${NAME}"`) or stored in `~/.hermes/.env`.
   - Supporting the file fallback proposed in issue `#3` (`~/.config/orrery/config.json` pointing to a `0600` key file, never mixing env and file sources) solves credentials uniformly for both hooks and MCP across CLI and GUI surfaces.
3. **Stdout discipline differs by harness**:
   - Claude Code and Codex allow empty stdout from `report-hook.mjs`.
   - **Cursor / Grok Build** (`preToolUse`, `subagentStart`), **Gemini CLI**, and **Antigravity** require valid JSON on stdout (`{}` or `{"permission": "allow"}` / `{"decision": "allow"}`) on exit `0`; empty or malformed stdout on permission hooks in Cursor/Grok Build fails closed and blocks tool execution.
4. **Monorepo installability**:
   - **Cursor / Grok Build** (`.cursor-plugin/marketplace.json`), **Devin CLI / Desktop** (`owner/repo#subdir` & `git-subdir`), and **Hermes** (`owner/repo/path/to/plugin`) install directly from subdirectories of `orrery-integrations`.
   - **Gemini CLI** (`gemini extensions install <repo-url>`) and **Antigravity** (`agy plugin install <repo-url>`) expect a plugin manifest at repository root for Git URL installs (subdirectory installs require a local clone, a separate repo, a release artifact, or official marketplace publishing).
   - **OpenCode** and **Pi** install cleanly from npm packages (and Pi also supports Git repos via `package.json` `"pi"` fields).

---

## 1. Cursor (Grok Build)

> **Primary-source note:** Cursor's official documentation at `https://cursor.com/docs/...` redirects to `https://docs.grok.com/build/...` ("Grok Build"), while retaining `.cursor-plugin/`, `.cursor/hooks.json`, `.cursor/mcp.json`, `${CURSOR_PLUGIN_ROOT}`, and `https://cursor.com/marketplace`.

### 1.1 Plugin Architecture & Distribution
- **Formats supported** ([Plugins reference](https://docs.grok.com/build/agents-window/reference/plugins.md)):
  - **Grok Build Plugin**: `.cursor-plugin/plugin.json` — supports rules, skills, agents, commands, `hooks/hooks.json`, `mcp.json`, and `variables`.
  - **Agent Plugins v1.0.0**: root `plugin.json` — portable skills and `mcp.json` only (no hooks; `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` are **not** expanded in `mcp.json`).
- **Multi-plugin monorepo marketplace**: Root `.cursor-plugin/marketplace.json` lists plugins via `{ "name", "source": "harnesses/cursor", ... }` — identical in spirit to `.claude-plugin/marketplace.json` ([Plugins reference — Multi-plugin repositories](https://docs.grok.com/build/agents-window/reference/plugins.md)).
- **Distribution**: Install from **Customize** UI / [Grok Build Marketplace](https://cursor.com/marketplace) (submit at `https://cursor.com/marketplace/publish`), Team Marketplaces, or local plugin paths via `workspaceOpen` hook / settings.
- **Path variables**: `${CURSOR_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_ROOT}` expand in `mcp.json` (`command`, `args`, `env`, `cwd`). Plugin hook processes receive `CURSOR_PLUGIN_ROOT`, `CURSOR_PROJECT_DIR`, `CURSOR_VERSION`, and `CLAUDE_PROJECT_DIR` ([Plugins reference](https://docs.grok.com/build/agents-window/reference/plugins.md), [Agents Window hooks](https://docs.grok.com/build/agents-window/hooks.md)).

### 1.2 Lifecycle Hooks
Two distinct hook surfaces exist ([Agents Window hooks](https://docs.grok.com/build/agents-window/hooks.md), [Terminal UI hooks](https://docs.grok.com/build/features/hooks.md)):
- **Agents Window / IDE / Plugin hooks (`hooks/hooks.json`, `.cursor/hooks.json`, `~/.cursor/hooks.json`)**:
  - Command hooks receive JSON on stdin and return JSON on stdout.
  - **Common stdin fields on all agent hooks**: `conversation_id`, `generation_id`, `model`, `model_id`, `model_params`, `hook_event_name`, `cursor_version`, `workspace_roots`, `user_email`, `transcript_path`.
  - **Mapping to `orrery.run.hook.v1` (100% coverage)**:
    - `sessionStart` (fire-and-forget; `session_id`, `is_background_agent`, `composer_mode`) → `run_started`
    - `sessionEnd` (fire-and-forget; `session_id`, `reason`, `duration_ms`, `final_status`) → `run_ended`
    - `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `stop` → `run_heartbeat`
    - `subagentStart` (`subagent_id`, `subagent_type`, `parent_conversation_id`, `subagent_model`) → `child_started`
    - `subagentStop` (`subagent_type`, `status`, `duration_ms`) → `child_ended`
  - **Exit code & stdout semantics**: Exit `0` uses stdout JSON; exit `2` blocks; other non-zero / timeout fails open unless `failClosed: true`. **Critical**: on permission hooks (`preToolUse`, `subagentStart`, `beforeShellExecution`, `beforeMCPExecution`, `beforeReadFile`), invalid or empty JSON on exit `0` **blocks the action (fail-closed)**. `report-hook.mjs` must write `{"permission":"allow"}` for permission hooks and `{}` for observational hooks.
  - **Working directory trap**: Plugin hooks run from `CURSOR_PLUGIN_ROOT`, **except** `stop` and `subagentStop`, which run from the workspace root. Always invoke scripts via `"node \"${CURSOR_PLUGIN_ROOT}/scripts/report-hook.mjs\""` (or read `CURSOR_PLUGIN_ROOT`) rather than relative `./scripts/...`.
- **Terminal UI (`~/.grok/hooks/*.json`, `<project>/.grok/hooks/*.json`)**:
  - Uses PascalCase event names (`SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`), supports `"type": "http"` in addition to `"command"`, and also reads `.cursor/hooks.json` and `.claude/settings.json` for compatibility ([Terminal UI hooks](https://docs.grok.com/build/features/hooks.md)).
- **Cloud Agents caveat**: Cloud Agents run `.cursor/hooks.json` from the repo, but **do not fire `sessionStart`, `sessionEnd`, or `beforeMCPExecution`/`afterMCPExecution`** (and do not read `~/.cursor/hooks.json` or `~/.cursor/mcp.json`) ([Agents Window hooks — Cloud Agent support](https://docs.grok.com/build/agents-window/hooks.md)).

### 1.3 MCP Support
- Supports `stdio`, `SSE`, and `Streamable HTTP` in plugin root `mcp.json`, project `.cursor/mcp.json`, or global `~/.cursor/mcp.json` ([MCP docs](https://docs.grok.com/build/agents-window/mcp.md)).
- Supports config interpolation (`${env:NAME}`, `${userHome}`, `${workspaceFolder}`) and plugin `variables` JSON Schema (`${VAR}`, configured by users/admins in **Plugins → Configure**).
- Plugin MCP servers are prefixed `plugin-<plugin-name>-<server-name>` in approval prompts.
- Can directly bundle `scripts/mcp-stdio.mjs` using `${CURSOR_PLUGIN_ROOT}/scripts/mcp-stdio.mjs`.

### 1.4 Gaps & Integration Effort
- **Effort**: **Low** — best fit in the command-hook family after Claude Code & Codex. Supports full `orrery.run.hook.v1` including subagents, `model`, and `harnessVersion`, plus `.cursor-plugin/marketplace.json` right in this monorepo.
- **Caveats**: Emit valid JSON on stdout (especially `{"permission":"allow"}` for `preToolUse`/`subagentStart`); use `$CURSOR_PLUGIN_ROOT` for `stop`/`subagentStop`; add `~/.config/orrery/config.json` fallback for desktop GUI env-var gaps.

---

## 2. Devin (CLI, Desktop, Cloud) & Windsurf

> **Primary-source consolidation:** `https://docs.windsurf.com/windsurf/cascade/hooks` and `https://docs.windsurf.com/windsurf/cascade/mcp` both return `HTTP 308` → `https://docs.devin.ai/desktop/devin-local/customizations`. Devin Desktop ("Devin Local") shares its agent harness with **Devin CLI**, so every plugin, hook, and MCP configuration works identically on Devin CLI and Devin Desktop (and legacy `.windsurf/rules/`, `.windsurf/skills/` are imported automatically) ([Devin Local Customizations](https://docs.devin.ai/desktop/devin-local/customizations)).

### 2.1 Plugin Architecture & Distribution
- **Manifest precedence** ([Devin CLI plugins](https://docs.devin.ai/cli/extensibility/plugins/overview)):
  1. `.devin-plugin/plugin.json`
  2. `.claude-plugin/plugin.json` (Claude Code fallback; expands `${CLAUDE_PLUGIN_ROOT}`)
  3. Root `plugin.json` (Agent Plugins v1.0.0; expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`, injects both as env vars into `stdio` servers)
  4. Bare `skills/<name>/SKILL.md` repos
- **Platform targeting**: `"platforms": ["local"]`, `["cloud"]`, or `["security"]` in `.devin-plugin/plugin.json` controls where the plugin activates (`local` = CLI + Desktop).
- **Installation channels**:
  - **CLI**: `devin plugins install forge-orbit/orrery-integrations#harnesses/devin` (syncs to Personal Cloud scope across CLI/Desktop/Cloud) or `devin plugins install --local ./harnesses/devin`.
  - **Official Marketplace**: PR to [CognitionAI/devin-marketplace](https://github.com/CognitionAI/devin-marketplace) supporting `git-subdir` entries pinned to a 40-char commit SHA ([Adding a plugin](https://github.com/CognitionAI/devin-marketplace/blob/main/.agents/skills/adding-a-plugin/SKILL.md)).
  - **Web UI / CI Upload API**: `PUT https://api.devin.ai/v3beta1/organizations/{org_id}/plugins/uploads` ([Upload plugin API](https://docs.devin.ai/api-reference/v3/plugins/put-organizations-plugin-upload)).
- **Playbooks deprecated**: Accounts created from October 24, 2026 use **Skills** (`SKILL.md`); legacy Playbooks migrate to Skills ([Creating Playbooks](https://docs.devin.ai/product-guides/creating-playbooks), [Devin Skills](https://docs.devin.ai/product-guides/skills)).

### 2.2 Lifecycle Hooks, Webhooks & Session API
- **Native command hooks (`hooks.json` in plugin root, `.devin/hooks.v1.json`, `.devin/config.json`, or imported from `.claude/settings.json`)** ([Hooks overview](https://docs.devin.ai/cli/extensibility/hooks/overview), [Lifecycle Hooks](https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks)):
  - Common stdin fields: `hook_event_name`, `session_id`, `prompt_id` (absent on `SessionStart`).
  - Exit `0` = allow, exit `2` = block, other non-zero/timeout = fail-open. Plugin hooks are documented as best-effort / fail-open.
  - **Event mapping**:
    - `SessionStart` (`source: "startup" | "resume"`) → `run_started` (in Cloud, runs asynchronously and re-fires with `resume` on every wake from sleep).
    - `SessionEnd` (`reason`) → `run_ended` (**CLI & Desktop ONLY — explicitly does not fire in Devin Cloud**).
    - `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `PostCompaction` → `run_heartbeat`.
  - **Missing fields/events**: No `SubagentStart` / `SubagentEnd` events, no `agent_id` / `agent_type`, and no `model` or `harnessVersion` in stdin payloads ([Subagents](https://docs.devin.ai/cli/subagents)).
- **Devin Cloud outbound webhooks & REST API**:
  - **No outbound session webhooks**: Devin Automations webhooks are **inbound-only** (external → Devin) ([Automations](https://docs.devin.ai/product-guides/automations)).
  - **REST API v3 (polling only)**: `GET /v3/organizations/{org_id}/sessions/{devin_id}` returns `session_id` (`devin-...`), `parent_session_id`, `child_session_ids`, `origin`, `devin_mode`, `status` (`new|claimed|running|suspended|resuming|exit|error`), and `status_detail` (`working|waiting_for_user|waiting_for_approval|finished|...`) ([Get Session](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session)).
  - **ACP WebSocket (`wss://api.devin.ai/acp/live`)**: Marked unstable / subject to change; built for actively driving sessions, not passive telemetry ([Devin ACP](https://docs.devin.ai/api-reference/acp)).

### 2.3 MCP Support & Credentials
- Both **Devin Cloud** and **Devin CLI / Desktop** support **Streamable HTTP** (recommended), **SSE**, and **stdio** ([Devin Cloud MCP](https://docs.devin.ai/work-with-devin/mcp), [CLI MCP Configuration](https://docs.devin.ai/cli/extensibility/mcp/configuration), [Plugin MCP Setups](https://docs.devin.ai/product-guides/plugin-mcp-setups)).
- **CLI / Desktop**: `.devin/mcp_config.json`, `.devin/mcp_config.local.json`, `~/.config/devin/mcp_config.json`, or plugin `.mcp.json`. Supports `${env:VAR}` and `${file:/path}` expansion. Note: MCP tools (`mcp__<server>__<tool>`) prompt for approval by default unless allowlisted in `permissions.allow` or skill `allowed-tools`.
- **Cloud credentials split**: Plugin MCP `${NAME}` placeholders read **only** values saved on that MCP's **Connect** sheet in Customize — not org/session secrets. Plugin command hooks in Cloud instead bind secrets via managed manifest `env` entries (`secret:org:NAME`, etc.) ([Devin plugins guide](https://docs.devin.ai/product-guides/plugins), [Secrets](https://docs.devin.ai/product-guides/secrets)).

### 2.4 Gaps & Integration Effort
- **Devin CLI & Devin Desktop (Windsurf) — Low effort, high value**: Ship a `"platforms": ["local"]` plugin in `harnesses/devin/` reusing `scripts/mcp-stdio.mjs` + `report-hook.mjs` (covers both Devin CLI and Windsurf/Devin Desktop; monorepo `#harnesses/devin` install works natively).
- **Devin Cloud — Keep MCP-first + optional lightweight plugin**: Because Cloud lacks `SessionEnd` hooks and outbound webhooks, keep Cloud on Streamable HTTP `/mcp` + `orrery_run_checkin`, optionally packaged as a `"platforms": ["cloud"]` plugin with `${ORRERY_TOKEN}` + an Orrery `SKILL.md` for one-click Customize/Marketplace setup.

---

## 3. Gemini CLI (`google-gemini/gemini-cli`)

### 3.1 Extension Architecture & Distribution
- **Directory layout & manifest (`gemini-extension.json`)** ([Extension reference](https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)):
  ```text
  my-extension/
  ├── gemini-extension.json   # name, version, description, mcpServers, settings, contextFileName
  ├── GEMINI.md               # Optional always-on context
  ├── hooks/hooks.json        # Lifecycle hooks (NOT inside gemini-extension.json)
  ├── skills/<name>/SKILL.md  # Optional skills
  └── scripts/                # report-hook.mjs, mcp-stdio.mjs
  ```
- **Install CLI**: `gemini extensions install <github-url-or-local-path> [--ref <ref>] [--auto-update] [--consent]` (copies into `~/.gemini/extensions/<name>/`; `gemini extensions link <path>` for local dev). Listed on [geminicli.com/extensions](https://geminicli.com/extensions).
- **Path variables**: `${extensionPath}`, `${workspacePath}`, `${/}` expand in both `gemini-extension.json` and `hooks/hooks.json`.
- **Settings prompts**: `settings` array in `gemini-extension.json` (`name`, `description`, `envVar`, `sensitive: true` stores in OS keychain / `.env` in the extension dir; managed via `gemini extensions config <name>`).

### 3.2 Lifecycle Hooks
- **Configuration (`hooks/hooks.json`)** ([Hooks reference](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)):
  - Top-level `hooks` object mapping event names to `{ matcher?, sequential?, hooks: [{ type: "command", command, timeout? }] }` (`timeout` is in **milliseconds**, default `60000`).
  - **Base stdin JSON (all hooks)**: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `timestamp`.
  - **Mapping to `orrery.run.hook.v1`**:
    - `SessionStart` (`source: "startup" | "resume" | "clear"`, advisory/never blocks) → `run_started`
    - `SessionEnd` (`reason: "exit" | "clear" | "logout" | "prompt_input_exit" | "other"`, best-effort/CLI does not wait) → `run_ended`
    - `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `PreCompress` → `run_heartbeat`
    - `BeforeModel` carries `llm_request.model` (the only hook with `model`; avoid `AfterModel` as it fires on every streaming chunk).
  - **Exit code & stdout contract**: Exit `0` parses stdout as JSON (**silence is mandatory**: print `{}` only, no plain text); exit `2` blocks; other non-zero logs a warning and continues.
  - **Gaps**: No `SubagentStart` / `SubagentStop` hooks; no `harnessVersion` field; `model` only appears on `BeforeModel`/`AfterModel`.

### 3.3 MCP Support & Environment Sanitization
- **Transports** ([MCP server docs](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)):
  - `command` + `args` = **stdio**
  - `httpUrl` + `headers` = **Streamable HTTP** (note: `url` is **SSE** in Gemini CLI, not Streamable HTTP!)
  - Default request `timeout` is **600,000 ms (10 minutes)** — ample for 20s `orrery_wait_for_input`.
  - Note: Extension `mcpServers` supports all MCP options **except** `trust: true` (and extension policy `.toml` files cannot grant `allow` or `yolo` decisions).
- **Critical Credential Sanitization**:
  - Gemini CLI **automatically strips sensitive env vars** (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*KEY*`, `*AUTH*`, `*CREDENTIAL*`) from extension and MCP subprocesses by default ([Extension reference — Environment variable sanitization](https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md), [MCP server docs — Security](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)).
  - **Fix**: Declare `ORRERY_URL`, `ORRERY_API_KEY`, and `ORRERY_API_KEY_FILE` in `gemini-extension.json` `settings` (or explicitly forward them in `mcpServers.orrery.env` via `"ORRERY_API_KEY": "$ORRERY_API_KEY"`), and/or support the `~/.config/orrery/config.json` fallback.

### 3.4 Gaps & Integration Effort
- **Effort**: **Low** — reuses `scripts/mcp-stdio.mjs` and a small `report-hook.mjs` adapter on Node 22+.
- **Caveats**: Env var sanitization requires explicit `settings` / `env` declarations; no subagent hooks; `gemini extensions install <git-url>` expects `gemini-extension.json` at repo root (no subdirectory URL syntax documented, so monorepo installs need a local clone, mirror repo, or release archive).

---

## 4. Google Antigravity (App, CLI `agy`, IDE, IDE Extensions)

### 4.1 Plugin Architecture & Distribution
- **Directory layout & manifest** ([Plugins](https://antigravity.google/docs/plugins/), [Build plugins](https://antigravity.google/docs/build-plugins/), [Schema](https://antigravity.google/schemas/v1/plugin.json)):
  ```text
  harnesses/antigravity/
  ├── plugin.json             # or .antigravity-plugin/plugin.json (takes precedence in multi-tool repos)
  ├── mcp_config.json         # MCP servers (NOT .mcp.json)
  ├── hooks.json              # Lifecycle hooks AT PLUGIN ROOT (NOT hooks/hooks.json!)
  ├── scripts/                # report-hook.mjs, mcp-stdio.mjs (0755 preserved in Marketplace)
  ├── skills/<name>/SKILL.md  # Optional skills
  ├── rules/AGENTS.md         # Optional always-on rules
  └── assets/logo.svg         # Required >=128px 1:1 icon for Marketplace
  ```
- **Install & validate CLI**:
  - `agy plugin validate [--strict] [--json] ./harnesses/antigravity`
  - `agy plugin install ./harnesses/antigravity` | `agy plugin install https://github.com/<owner>/<repo>` | `agy plugin install <name>@antigravity-plugins-partners`
  - Installs to `~/.gemini/config/plugins/<name>/` (synced across App, CLI, and IDE) or workspace `.agents/plugins/<name>/`.
  - Also supports `agy plugin import claude` / `agy plugin import gemini` for user-scope installs ([Migrate from Claude Code](https://antigravity.google/docs/migration/claude-code/), [Migrate from Gemini CLI](https://antigravity.google/docs/cli/gcli-migration/)).
- **Path variables**: `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` expand in `mcp_config.json` (`args`, `cwd`, `env`) and are exported as env vars to MCP server and hook processes. **In `hooks.json`**, commands run with `cwd = <plugin-root>` and must use relative paths (`node ./scripts/report-hook.mjs`), NOT `${PLUGIN_ROOT}` ([Build plugins — Plugin path variables](https://antigravity.google/docs/build-plugins/)).

### 4.2 Lifecycle Hooks
- **Schema quirks** ([Hooks](https://antigravity.google/docs/hooks/), [Build plugins — Lifecycle hooks](https://antigravity.google/docs/build-plugins/)):
  - Top-level keys in `<plugin-root>/hooks.json` are **named hook groups** (e.g., `{"orrery": { ... }}`).
  - `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop` take a **flat array** of handler objects; `PreToolUse` and `PostToolUse` require `{ "matcher": "*", "hooks": [...] }`.
  - Only `"type": "command"` is supported; hooks run **synchronously** (default 30s timeout; keep Orrery fetch timeout tight, e.g. 2000ms).
  - Must exit `0` and print a JSON object to stdout (`{"decision": "allow"}` for `PreToolUse`, `{}` for `PostToolUse`/`SessionStart`/`PreInvocation`/`PostInvocation`/`Stop`). Non-zero exit fails open.
- **Stdin payload (camelCase protojson)**: Every hook receives `conversationId`, `modelName`, `hookEventName`, `cwd`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `lastUserInput`.
- **Mapping to `orrery.run.hook.v1`**:
  - `SessionStart` → `run_started` (`nativeSessionId = conversationId`, `model = modelName`)
  - `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse` → `run_heartbeat`
  - `Stop` (`terminationReason`, `fullyIdle`, `continuationActive`) → `run_ended` when `fullyIdle === true` (best available proxy; **no `SessionEnd` event exists**)
- **Gaps**: No `SessionEnd`, no `SubagentStart` / `SubagentStop` (`PostToolUse` on `invoke_subagent` does not expose tool output, so child `conversationId` cannot be read), no `harnessVersion` field.

### 4.3 MCP Support & Credentials
- **Transports** ([MCP](https://antigravity.google/docs/mcp/)): `stdio` (`command`, `args`, `env`, `cwd`) and **Streamable HTTP** (`serverUrl` or `url`, `headers`, `oauth`, `variables`). Legacy HTTP+SSE and `httpUrl` are unsupported.
- **Timeouts & Eager loading**: Default `timeoutSeconds` is **180s per tool call** (300s connect). MCP tools default to **lazy loading** (`call_mcp_tool`), so mark `"tools": { "orrery_wait_for_input": { "eager": true } }` in `mcp_config.json` to avoid an extra schema-discovery turn.
- **Namespacing**: Plugin servers are namespaced `<plugin-name>_<server-key>`.
- **Credentials**:
  - `mcpServers.<server>.variables` enables a native UI/CLI prompt dialog (`${VAR}` in `mcp_config.json`), though installing via CLI leaves the plugin disabled until configured in `/plugin` or the App UI, and `variables` do not pass into `hooks.json`.
  - For local plugins using `mcp-stdio.mjs` + hooks, env vars + `~/.config/orrery/config.json` fallback covers CLI, App, and IDE cleanly.
  - **Remote Agents caveat**: Local stdio plugins do not run in `agy --remote-agent`; Remote Agents require a Marketplace-published hosted HTTPS MCP server with OAuth or `variables` ([Remote Agents](https://antigravity.google/docs/remote-agents/)).

### 4.4 Gaps & Integration Effort
- **Effort**: **Low–Medium** — reuses `scripts/mcp-stdio.mjs` + a thin camelCase `report-hook.mjs`, validates via `agy plugin validate`.
- **Caveats**: Synchronous hooks, no `SessionEnd` or subagent hooks, root-only GitHub URL installs (monorepo needs local install or Antigravity Partner Marketplace submission), and GUI env-var inheritance.

---

## 5. Pi (`earendil-works/pi`, formerly `badlogic/pi-mono`)

### 5.1 Extension / Package Architecture & Distribution
- **Runtime**: In-process TypeScript/JavaScript extensions loaded directly via `jiti` inside Pi's Node.js (≥22.19) process ([extensions.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)).
- **Distribution (Pi Packages)** ([packages.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)):
  - Standard npm package (`"keywords": ["pi-package"]` for [pi.dev/packages](https://pi.dev/packages)), Git repo, or local dir.
  - Declares host libraries (`@earendil-works/pi-coding-agent`, `typebox`) in `peerDependencies: { ...: "*" }` (aliased to Pi's own instances at load; legacy `@mariozechner/*` is aliased too).
  - Install CLI: `pi install npm:@forge-orbit/pi-orrery` | `pi install git:github.com/...` | `pi install ./local-pkg`.
  - **Project trust caveat**: Project-local installs (`-l` / `.pi/extensions`) require interactive Project Trust; recommend global install (`~/.pi/agent/settings.json`) so Orrery loads in any repo.

### 5.2 Lifecycle Hooks
- **API**: In-process `pi.on(eventName, handler)` receiving `(event, ctx: ExtensionContext)` ([extensions.md — Events](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)).
- **Correlation & Metadata**:
  - `nativeSessionId`: `ctx.sessionManager.getSessionId()` (UUID or `--session-id`, present even for ephemeral sessions) ([session-format.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)).
  - `model`: `ctx.model` (`${provider}/${id}`), updated via `model_select`.
  - `harnessVersion`: `VERSION` exported from `@earendil-works/pi-coding-agent` ([src/index.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/index.ts)).
- **Mapping to `orrery.run.hook.v1`**:
  - `session_start` (`reason: "startup"|"reload"|"new"|"resume"|"fork"`) / `before_agent_start` / `agent_start` → `run_started`
  - `turn_start`, `tool_execution_start`, `tool_execution_end`, `agent_settled` → `run_heartbeat`
  - `session_shutdown` (`reason: "quit"|"reload"|"new"|"resume"|"fork"`) → `run_ended`
- **Blocking & Error Isolation**:
  - `ExtensionRunner.emit()` awaits handlers sequentially with per-handler `try/catch` ([runner.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/runner.ts#L1109-L1138)). Telemetry handlers **must fire-and-forget** HTTP POSTs with `AbortSignal.timeout` so they never stall turns (with a short bounded `await` on `session_shutdown`).
- **Subagent gap**: Pi core intentionally omits built-in subagents ([README.md](https://github.com/earendil-works/pi/blob/main/README.md)); `child_started` / `child_ended` are unavailable natively.

### 5.3 MCP Support, Custom Tools & Credentials
- **Built-in MCP (`builtin:mcp` / `@earendil-works/pi-mcp`)** ([mcp.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)):
  - Supports **stdio** and **Streamable HTTP** (legacy SSE rejected).
  - Extensions register servers programmatically via `pi.registerMcpServer("orrery", { url, headers: { Authorization: "Bearer ..." }, exposure: "direct", timeout: 60 })`!
  - **Caveats**: Default server `exposure` is `"codemode"` — must explicitly set `exposure: "direct"` so Orrery tools appear directly to the model. Default timeout is **60s** (reset on progress notifications). `registerMcpServer()` requires `builtin:mcp` (guard gracefully if user passes `--no-mcp` or replaces `/mcp`).
  - Does not send `PI_SESSION_ID` in MCP `_meta` ([client.ts](https://github.com/earendil-works/pi/blob/main/packages/mcp/src/client.ts#L596-L766)).
- **Native `orrery_wait_for_input` tool**: `pi.registerTool({ name: "orrery_wait_for_input", exposure: "direct", execute(id, params, signal, onUpdate, ctx) { ... } })` runs in-process with **no fixed timeout** ([agent-loop.ts](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts#L824-L847)), cooperative cancellation via `signal`, live TUI progress via `onUpdate`, and direct access to `ctx.sessionManager.getSessionId()`.
- **Credentials**: Direct access to `process.env` and `node:fs` in-process (`mcp.json` also supports `${VAR}` and `!command` interpolation). Guard any `ctx.ui.*` calls behind `ctx.hasUI` for `rpc`/`json`/`print` modes.

### 5.4 Gaps & Integration Effort
- **Effort**: **Low** — one TypeScript Pi package handles hooks, remote HTTP MCP registration, and native `orrery_wait_for_input` cleanly without spawning `mcp-stdio.mjs`.
- **Caveats**: No native subagents; fire-and-forget HTTP inside sequential `pi.on(...)`; guard `registerMcpServer()` when `builtin:mcp` is disabled.

---

## 6. OpenCode (`anomalyco/opencode` V2)

### 6.1 Plugin Architecture & Distribution
- **Runtime**: In-process JS/TS ESM plugins inside the OpenCode server using `@opencode/plugin` v2.4.4 (`Plugin.define({ id: "orrery", async setup(ctx) { ... } })`) ([Building plugins](https://opencode.ai/docs/build/plugins/), [Server plugin docs](https://opencode.ai/docs/build/plugins/server/)).
- **V1 vs V2 breaking change**: V1 (`@opencode-ai/plugin`) plugins do **not** run in V2 ([V1 Migration Guide](https://opencode.ai/docs/build/plugins/migrate-v1/)). Dual V1 (≥1.18.29) + V2 support is possible by exporting `{ ...Plugin.define({ id, setup }), async server() { ... } }`.
- **Distribution**: `opencode plugin add @forge-orbit/opencode-orrery` (npm, Git spec, or local directory in `opencode.json(c)` `plugins` array; auto-checks updates every 24h with rollback on load failure) ([Plugins docs](https://opencode.ai/docs/plugins/)). Also supports plugin `options` in `opencode.json(c)` via `ctx.options`.

### 6.2 Lifecycle Hooks & Event Stream
- **Non-blocking event stream (`ctx.event.subscribe()`)** — ideal for Orrery ([event.ts](https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/promise/event.ts), [session-event.ts](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/session-event.ts), [subagent-job.ts](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/subagent-job.ts)):
  - Consumes asynchronously off the server's `Bus.Service` PubSub — never blocks turns or tool calls; auto-cleaned up on unload.
  - Subagents are full child `Session`s with `parentID` and `agent` set!
  - **Mapping to `orrery.run.hook.v1` (100% coverage)**:
    - `session.created` (`sessionID`, `parentID?`, `agent?`, `model?`, `location`) → cache parent/child/model state (hydrate misses via `ctx.session.get({ sessionID })`)
    - `session.execution.started` (`sessionID`) → `run_started` (root) or `child_started` (`runKey.nativeSessionId = parentID`, `agentId = sessionID`, `agentType = agent`)
    - `session.step.started` (`sessionID`, `model`, `agent`) / `session.tool.called` → `run_heartbeat` + authoritative model
    - `session.execution.succeeded` | `failed` | `interrupted` → `run_ended` (root) or `child_ended` (child)
    - `harnessVersion`: `ctx.app.version`
- **Multi-location deduplication caveat**: Plugins instantiate once per project `ctx.location`, while `ctx.event.subscribe()` receives server-wide events. Filter by `event.location === ctx.location` (or dedupe per `sessionID`) so multiple open workspaces do not double-report.

### 6.3 MCP Support, Custom Tools & Credentials
- **Programmatic MCP registration (`ctx.mcp.transform`)**: Registers Orrery's Streamable HTTP `/mcp` server directly (`type: "remote"`, `url`, `headers: { Authorization: "Bearer ..." }`, **`oauth: false`**, **`codemode: false`**, **`protocol: "legacy"`** if Orrery speaks MCP ≤ `2025-11-25`) ([MCP servers docs](https://opencode.ai/docs/mcp-servers/), [Server plugin docs](https://opencode.ai/docs/build/plugins/server/)).
- **Session ID in MCP `_meta`**: OpenCode automatically attaches `params._meta["ai.opencode/sessionID"]` on both stdio and HTTP MCP calls ([tool/mcp.ts](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/mcp.ts)).
- **Native `orrery_wait_for_input` tool (`ctx.tool.transform`)**: Registers `orrery_wait_for_input` directly in-process with `options: { codemode: false }`, `context.sessionID`, `context.signal`, and `context.progress(...)` — no `mcp-stdio.mjs` needed. Neither native tools nor remote MCP (12-hour default execution timeout) constrain the 20s wait.
- **Credentials**: Direct `process.env` + `node:fs` access in-process (config files also support `{env:VAR}` and `{file:path}`, though they cannot nest).

### 6.4 Gaps & Integration Effort
- **Effort**: **Low–Medium** — cleanest full-fidelity telemetry model (non-blocking PubSub + native subagents + `ctx.app.version` + native tool).
- **Caveats**: Decide whether to target V2-only or dual V1+V2; filter multi-location bus events; explicitly disable `oauth` and `codemode` on remote MCP registration.

---

## 7. Hermes Agent (`NousResearch/hermes-agent`)

### 7.1 Plugin Architecture & Distribution
Hermes offers **two** plugin packaging formats ([Plugins user guide](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/plugins.md), [Build a Hermes Plugin](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/developer-guide/plugins/index.md)):
1. **Native Python Plugin (`plugin.yaml` + `__init__.py` with `register(ctx)`)**:
   - Lives in `~/.hermes/plugins/<name>/` (global/profile-scoped; **project-local `.hermes/plugins/` is not loaded by the gateway**).
   - Supports `ctx.register_tool()`, `ctx.register_hook()`, `ctx.register_skill()`, `ctx.register_command()`, `ctx.call_mcp()`, `requires_env` install prompts, and durable `plugin_data_dir()`.
   - **Distribution**: `hermes plugins install owner/repo/path/to/plugin [--ref <40-char-sha>] [--enable]` (supports monorepo subdirectory installs!), official Hermes Plugin Catalog, pip `hermes_agent.plugins` entry points, and `hermes://plugin/install?repo=...` Desktop deep links.
   - **Opt-in gate**: Third-party plugins are disabled by default until added to `plugins.enabled` in `~/.hermes/config.yaml` (or `--enable`).
2. **Portable Agent Plugins v1 (`plugin.json` + `mcp.json` + `skills/`)**:
   - Bundles `skills/*/SKILL.md` and `stdio` or `streamable-http` MCP servers in `mcp.json` (`PLUGIN_ROOT` and `PLUGIN_DATA` supported), but **does not support hooks or Python tools**.

### 7.2 Lifecycle Hooks (4 Systems)
Hermes has four hook systems ([Event Hooks](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/hooks.md)):
1. **Plugin Hooks (`ctx.register_hook()`, CLI + Gateway + Desktop/TUI)** — **best fit for an Orrery Python plugin**:
   - Rich catalog with full session and subagent coverage:
     - `on_session_open` (`session_id`, `platform`, `reason: "create"|"resume"`) / `on_session_start` (`session_id`, `model`, `platform`) → `run_started`
     - `pre_llm_call` / `post_tool_call` (`session_id`, `conversation_id`, `model`, `tool_name`) → `run_heartbeat`
     - `on_session_end` (turn finalization) / `on_session_finalize` (teardown) / `agent_loop_stopped` → `run_ended`
     - `subagent_start` (`parent_session_id`, `child_session_id`, `child_role`) → `child_started`
     - `subagent_stop` (`parent_session_id`, `child_session_id`, `child_role`, `child_status`, `duration_ms`) → `child_ended`
   - **Execution & failure isolation**: Callbacks must accept `**kwargs`. Exceptions are caught and logged. Timeout-bounded callbacks (`plugins.hook_callback_timeout`, default 30s) fail open for observers (`post_tool_call`, `on_session_open`), while `pre_tool_call` **fails closed** on timeout/error — so Orrery should hook `post_tool_call` / observers only and post HTTP on a background queue/daemon thread. Note `conversation_id` persists across rotating compression and is shared by delegated subagents.
2. **Shell Hooks (`hooks:` in `~/.hermes/config.yaml`)**: Runs any language subprocess via stdin/stdout JSON across CLI/Gateway/Desktop, but requires per-command first-use user consent (`~/.hermes/shell-hooks-allowlist.json`) and manual `config.yaml` editing.
3. **Outbound Webhooks (`hooks.outbound:` in `~/.hermes/config.yaml`)**: Built-in fire-and-forget background HTTP POST with HMAC-SHA256 (`X-Hermes-Signature-256`) for any plugin-hook event, but emits Hermes's own wire schema (not `orrery.run.hook.v1`, and no Bearer auth header support).
4. **Gateway Hooks (`~/.hermes/hooks/<name>/HOOK.yaml` + `handler.py`)**: Messaging gateway only (not CLI/TUI/Desktop).

### 7.3 MCP Support & Credentials
- **Native MCP client (`mcp_servers` in `~/.hermes/config.yaml`)** ([MCP Config Reference](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/mcp-config-reference.md)):
  - Supports **stdio** and **Streamable HTTP** (`url`, `headers`, `timeout: 300` default seconds, `protocol: auto|stateless|legacy`).
  - Supports `${VAR}` and `${env:VAR}` interpolation from `~/.hermes/.env` (falling back to process env); fails closed on unresolved `${VAR}` in HTTP `url`/`headers`.
- **Gap between native Python plugins and MCP**:
  - A native `plugin.yaml` plugin can register `orrery_wait_for_input` directly as a Python tool (`ctx.register_tool()`) and call configured MCP servers via `ctx.call_mcp()` (only if the operator adds `"orrery"` to `plugins.entries.<plugin>.mcp_allowlist`), **or** call Orrery's `/mcp` HTTP endpoint directly from Python.
  - However, native `plugin.yaml` plugins do not declare `mcp_servers` entries automatically — users must either add `mcp_servers.orrery` in `~/.hermes/config.yaml` (e.g. via `hermes mcp add` or a setup subcommand registered via `ctx.register_cli_command()`) or install a companion Portable Agent Plugin `mcp.json`.

### 7.4 Gaps & Integration Effort
- **Effort**: **Medium** — requires a Python package (cannot reuse JS `report-hook.mjs` / `mcp-stdio.mjs` inside a native plugin) and a two-part setup (native Python plugin for hooks + `orrery_wait_for_input`, plus `mcp_servers.orrery` config in `~/.hermes/config.yaml`, which the plugin can automate via `ctx.register_cli_command("setup", ...)`).
- **Strengths**: Full `child_started` / `child_ended` subagent telemetry, `requires_env` install prompt, monorepo subdirectory install (`hermes plugins install forge-orbit/orrery-integrations/harnesses/hermes`), and `hermes://` one-click Desktop links.

---

## Recommended Implementation Order

1. **Tier 1 — Fast wins sharing the existing Node 22+ `mcp-stdio.mjs` + `report-hook.mjs` pattern**
   1. **Cursor / Grok Build** (`harnesses/cursor/` + root `.cursor-plugin/marketplace.json`): Highest feature parity with Claude Code/Codex (100% of `orrery.run.hook.v1` including subagents, `model`, `harnessVersion`) and native monorepo marketplace support.
   2. **Devin CLI & Devin Desktop / Windsurf** (`harnesses/devin/`): One plugin covers **both** Devin CLI and Windsurf/Devin Desktop, supports monorepo `#harnesses/devin` install, and can include a lightweight cloud-compatible MCP + Skill setup.
   3. **Gemini CLI** (`harnesses/gemini-cli/`): Clean `gemini-extension.json` + `hooks/hooks.json` reusing `mcp-stdio.mjs`, with explicit `settings` / `env` allowlisting to work around env sanitization.
   4. **Google Antigravity** (`harnesses/antigravity/`): Reuses `mcp-stdio.mjs` + camelCase `report-hook.mjs`, validates with `agy plugin validate`.
2. **Tier 2 — Native JS/TS in-process SDK packages (npm)**
   5. **Pi** (`harnesses/pi/` or `@forge-orbit/pi-orrery`): Small, clean single TypeScript package covering hooks, programmatic HTTP MCP registration, and native `orrery_wait_for_input`.
   6. **OpenCode V2** (`harnesses/opencode/` or `@forge-orbit/opencode-orrery`): Full-fidelity non-blocking PubSub telemetry (including subagents) + programmatic HTTP MCP + native `orrery_wait_for_input`.
3. **Tier 3 — Python ecosystem**
   7. **Hermes Agent** (`harnesses/hermes/`): Native Python plugin (`plugin.yaml` + `register(ctx)`) with full subagent hooks, native `orrery_wait_for_input`, and a `hermes orrery setup` CLI command to wire `mcp_servers.orrery` in `~/.hermes/config.yaml`.

> **Prerequisite worth landing first (or alongside Tier 1):** Implement the `~/.config/orrery/config.json` credential fallback (discussed in `#3`) in shared `mcp-stdio.mjs` and hook helpers before duplicating them into 4+ new harnesses—otherwise GUI harnesses (Cursor/Grok Build, Devin Desktop/Windsurf, Antigravity) and env-sanitizing harnesses (Gemini CLI) will hit credential friction immediately.

---

## Primary Sources Index

### Cursor / Grok Build
- Plugins overview: https://docs.grok.com/build/agents-window/plugins.md
- Plugins reference & marketplace manifest: https://docs.grok.com/build/agents-window/reference/plugins.md
- Agents Window hooks: https://docs.grok.com/build/agents-window/hooks.md
- Terminal UI hooks: https://docs.grok.com/build/features/hooks.md
- Agents Window MCP: https://docs.grok.com/build/agents-window/mcp.md

### Devin & Windsurf (Devin Desktop / Devin Local)
- Devin Local Customizations (target of `docs.windsurf.com/windsurf/cascade/hooks` & `.../mcp`): https://docs.devin.ai/desktop/devin-local/customizations
- Devin CLI Plugins: https://docs.devin.ai/cli/extensibility/plugins/overview
- Devin Cloud Plugins: https://docs.devin.ai/product-guides/plugins
- Devin Plugin MCP Setups: https://docs.devin.ai/product-guides/plugin-mcp-setups
- Devin Marketplace contribution spec: https://github.com/CognitionAI/devin-marketplace/blob/main/.agents/skills/adding-a-plugin/SKILL.md
- Devin Hooks overview & lifecycle reference: https://docs.devin.ai/cli/extensibility/hooks/overview , https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks
- Devin CLI Subagents: https://docs.devin.ai/cli/subagents
- Devin CLI MCP configuration: https://docs.devin.ai/cli/extensibility/mcp/configuration
- Devin Cloud MCP & Secrets: https://docs.devin.ai/work-with-devin/mcp , https://docs.devin.ai/product-guides/secrets
- Devin Skills & Playbooks migration: https://docs.devin.ai/product-guides/skills , https://docs.devin.ai/product-guides/creating-playbooks
- Devin Automations (inbound webhooks) & REST API v3 Sessions: https://docs.devin.ai/product-guides/automations , https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session
- Devin Plugin Upload API & ACP WebSocket: https://docs.devin.ai/api-reference/v3/plugins/put-organizations-plugin-upload , https://docs.devin.ai/api-reference/acp

### Gemini CLI
- Extension reference: https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md
- Hooks reference: https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md
- MCP servers: https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md

### Google Antigravity
- Plugins & Build plugins: https://antigravity.google/docs/plugins/ , https://antigravity.google/docs/build-plugins/ , https://antigravity.google/schemas/v1/plugin.json
- Hooks & MCP: https://antigravity.google/docs/hooks/ , https://antigravity.google/docs/mcp/
- Migration & Remote Agents: https://antigravity.google/docs/migration/claude-code/ , https://antigravity.google/docs/cli/gcli-migration/ , https://antigravity.google/docs/remote-agents/

### Pi (`earendil-works/pi`)
- Repository README & Extensions: https://github.com/earendil-works/pi/blob/main/README.md , https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md
- Packages & Built-in MCP: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md , https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md
- Session format & Env vars: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md , https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/environment-variables.md
- Source verification (`runner.ts`, `agent-loop.ts`, `mcp/src/client.ts`): https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/runner.ts , https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts , https://github.com/earendil-works/pi/blob/main/packages/mcp/src/client.ts

### OpenCode (`anomalyco/opencode`)
- Plugins & V1 Migration: https://opencode.ai/docs/plugins/ , https://opencode.ai/docs/build/plugins/ , https://opencode.ai/docs/build/plugins/server/ , https://opencode.ai/docs/build/plugins/migrate-v1/
- MCP servers & Config: https://opencode.ai/docs/mcp-servers/ , https://opencode.ai/docs/config/
- Source verification (`session-event.ts`, `subagent-job.ts`, `tool/mcp.ts`, `plugin/hooks.ts`): https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/session-event.ts , https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/subagent-job.ts , https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/mcp.ts , https://github.com/anomalyco/opencode/blob/dev/packages/core/src/plugin/hooks.ts

### Hermes Agent (`NousResearch/hermes-agent`)
- Plugins user guide & developer guide: https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/plugins.md , https://github.com/NousResearch/hermes-agent/blob/main/website/docs/developer-guide/plugins/index.md
- Event hooks (Gateway, Plugin, Shell, Outbound Webhooks): https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/hooks.md
- MCP config reference: https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/mcp-config-reference.md
