# Coding Standards

These standards apply to all code and tests in `orrery-integrations`. They work alongside `GLOSSARY.md` and `docs/adr/`.

## Vocabulary & Architecture

- **Use `GLOSSARY.md` terms** (`Harness`, `Integration`, `Bridge Integration`, `In-Process Integration`, `Cloud MCP Integration`, `Credential Source`). Reserve harness-native nouns (`plugin`, `extension`) for a harness's own manifest or CLI wording.
- **Respect ADRs explicitly.** If a change needs to deviate from an accepted ADR in `docs/adr/`, flag the conflict and amend the ADR instead of silently diverging.
- **Keep Bridge and In-Process Integrations zero-dependency.** Root `package.json` and `shared/*.mjs` must use only Node built-ins; `npm test` must pass with no install or build step. JS In-Process Integrations ship `.mjs` + `.d.ts` and declare Harness SDKs only as host-provided `peerDependencies`. Python In-Process Integrations (Hermes) ship `plugin.yaml` + `__init__.py` plus standard-library `.py` modules only; `python3 -m unittest` must pass with no pip install, and a dedicated CI job runs it alongside the Node suite (ADR 0003 and ADR 0004).
- **Isolate the installer's prompt dependency.** Only `packages/installer/package.json` may declare `@clack/prompts`. `packages/installer/src/` uses Node 22 built-ins plus the synced shared core, and `tui.mjs` loads `@clack/prompts` through a lazy `import()` only for a real TTY, with an injectable UI adapter and a `node:readline/promises` fallback. Never let the prompt library reach a Harness runtime or a root test import.
- **Edit `shared/`, never bundled JS copies.** All shared runtime logic lives in `shared/{credentials,inbox-wait,hook-runtime,mcp-stdio}.mjs`. `pnpm sync:shared` copies all four into every Bridge Integration's `scripts/` directory and copies `{credentials,inbox-wait,hook-runtime}.mjs` into every JS In-Process Integration's `src/shared/` directory and the installer's `packages/installer/src/shared/` directory; packaging enforces byte-for-byte parity for all three locations. Python In-Process Integrations keep their own stdlib ports and are never touched by `sync:shared`; change `harnesses/hermes/wait_tool.py` and its `credentials.py` together with the JS modules. Per-harness `report-hook.mjs` files must stay thin pure mappers importing `./hook-runtime.mjs`; `mcp-stdio.mjs` imports `./inbox-wait.mjs` rather than duplicating the wait state machine.

## Credentials, Network & Hook Safety

- **Enforce ADR 0001 precedence exactly:** `ORRERY_CONFIG_FILE` → `$XDG_CONFIG_HOME/orrery/config.json` → `%APPDATA%\orrery\config.json` on Windows or `~/.config/orrery/config.json` on POSIX. Never mix environment variables and `config.json`, never accept inline raw keys in `config.json`, and never fall back to an implicit `localhost` URL.
- **Preserve reverse-proxy URL subpaths and refuse redirects.** Always append endpoints to `url.pathname` (never `new URL("/api/...", base)`) and set `redirect: "error"` on every `fetch()`.
- **Allowlisted metadata only.** Hooks must never read, log, or transmit transcripts, prompts, tool inputs, or tool outputs. Redact credential-shaped strings from stderr and trace logs.
- **Declare explicit `--stdout=<mode>` in every `hooks.json`.** Permission hooks that fail closed in their Harness (such as Cursor `preToolUse`/`subagentStart` and Antigravity `PreToolUse`) must pass their allow-mode CLI flag so valid allow JSON is emitted even on empty or malformed stdin.
- **Preserve Orrery state-machine invariants:**
  - If a Harness maps turn-end (`Stop`) to `run_ended`, its turn-start hook (`UserPromptSubmit` / `PreInvocation`) must map to `run_started` so multi-turn conversations revive cleanly (Orrery never revives an explicitly ended run on `run_heartbeat`).
  - Never emit `child_ended` with `agentId: null` when a Harness started children with a non-null `agentId` (Orrery treats `agentId: null` as anonymous and inserts a duplicate ended row while leaving the active child row orphaned).
- **Keep `hooks.json` and MCP configs honest about Harness constraints.** Forward every required env var (including `ORRERY_CONFIG_FILE`, `XDG_CONFIG_HOME`, `APPDATA`) through any Harness env allowlist or sanitizer (e.g. Codex `env_vars`, Gemini CLI `settings` / `env`), and use plugin-root path variables when a Harness's hook `cwd` can differ from the Integration root.

## Testing & Verification Discipline

- **Never inherit ambient `process.env` in subprocess tests.** Build child environments from a minimal baseline (`PATH`, `HOME`, `USERPROFILE`, `SystemRoot`) plus explicit test variables so developer shell exports (`ORRERY_URL`, `ORRERY_API_KEY`, `XDG_CONFIG_HOME`) can never leak into tests or hit a live server.
- **Enforce Harness env allowlists in Seam 1 tests.** When a Harness MCP config declares an `env_vars` allowlist (or sanitizer behavior), the subprocess test helper must filter child env through that allowlist so omitted variables fail CI.
- **Prove every branch is actually reached.** Never write vacuous negative tests (for example, returning `"answered"` on the first poll in a fresh-lease test so claim inspection never runs). Assert the exact call sequence.
- **Test outer boundaries first.** Prefer manifest-driven subprocess tests against loopback `node:http` servers (`scripts/mcp-stdio.test.mjs`, `scripts/packaged-hooks.test.mjs`, `scripts/validate-manifests.test.mjs`) over mocking internal helpers.
- **Keep formal verification in sync.** After changing `waitForInput`, claim inspection, renewal arguments, or adding a Bridge or In-Process Integration, run `node .agents/skills/verify-inbox-claim/scripts/check.mjs` and verify all 432 traces pass per bundled bridge, per JS `inbox-wait.mjs` copy, and for the Python `harnesses/hermes/wait_tool.py` through `scripts/python-adapter.py`. Run the Python scratch break as well when the Hermes wait logic changes.
