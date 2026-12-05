# In-process zero-dependency ESM Integrations on a four-module shared core

Status: accepted

Wave 2 adds In-Process Integrations (`harnesses/pi/`, `harnesses/opencode/`) that load directly inside a Harness's native SDK runtime. They subscribe to lifecycle events in process, register Orrery's remote `/mcp` endpoint programmatically, and expose `orrery_wait_for_input` without a stdio proxy. They must inherit the same Credential Source (ADR 0001) and the same formally verified lease fence as every Bridge Integration.

This ADR refines ADR 0003: Wave 2 Pi and OpenCode ship zero-dependency ESM `.mjs` + `.d.ts` packages that run directly under root `npm test`, instead of requiring the isolated TypeScript/npm build CI job contemplated when ADR 0003 was accepted.

## Decision

- **In-Process Integrations ship zero-runtime-dependency ESM.** A package is `.mjs` source plus hand-written `.d.ts` declarations. The Harness SDK is a host-provided `peerDependencies` entry; nothing is bundled, installed, or transpiled to run the package. Root `pnpm test` (or `npm test`) executes the source directly on Node 22+ with no build step and no `node_modules` install.
- **The canonical `shared/` core has four zero-dependency modules:** `credentials.mjs`, `inbox-wait.mjs`, `hook-runtime.mjs`, and `mcp-stdio.mjs`. `inbox-wait.mjs` owns the Streamable HTTP `/mcp` caller (`createMcpClient`, `parseMcpResponse`) and the fenced `waitForInput` state machine (`WAIT_TOOL_SCHEMA`, `toolResult`). `mcp-stdio.mjs` imports it instead of owning a second copy. `hook-runtime.mjs` also exports `deliverReport` for in-process callers that need `AbortSignal`, injected credentials, and a bounded timeout without touching CLI stdin/stdout.
- **One sync step serves both runtime models.** `scripts/sync-shared.mjs` copies all four modules into every Bridge Integration's `scripts/` directory and the three in-process modules (`credentials.mjs`, `inbox-wait.mjs`, `hook-runtime.mjs`) into every In-Process Integration's `src/shared/` directory. Each `harnesses/<id>/` directory is installed standalone, so no Integration may import `../../shared/...` at run time.
- **Discovery is package-shaped, not a hardcoded list.** An In-Process Integration is any `harnesses/<id>/` directory that has a `package.json` and a `src/` directory and no `scripts/report-hook.mjs` bridge entrypoint. A Bridge Integration is any directory that ships `scripts/report-hook.mjs`. Every remaining Integration is a Cloud MCP Integration. The sync step and the release packager use the same rules.
- **Release packaging classifies and checks both tiers.** `scripts/package-release.mjs` reports each Integration as `bridge`, `cloud`, or `in-process`. Before staging it refuses to run while a Bridge Integration's `scripts/` copy or an In-Process Integration's `src/shared/` copy has drifted from `shared/`. Staging excludes `*.test.mjs`, preserves executable mode bits, and rejects bundle-escaping relative references for both tiers.
- **Credential Source parity (extending ADR 0001 for host plugin options):** In-Process Integrations inherit ADR 0001's strict non-mixing rule. Where a Harness exposes native per-plugin configuration (OpenCode V2 `ctx.options`), any non-empty credential option (`url`, `apiKey`, `apiKeyFile`) selects `ctx.options` exclusively without borrowing from environment variables or `config.json`; `ctx.options.configFile` applies only when no ADR 0001 credential environment variable is set (`usesEnvCredentialSource(env)` is false).
- **Formal verification covers both tiers.** `node .agents/skills/verify-inbox-claim/scripts/check.mjs` runs 432 traces against every `harnesses/*/scripts/mcp-stdio.mjs` bridge, against `shared/inbox-wait.mjs`, and against every `harnesses/*/src/shared/inbox-wait.mjs` copy. In-process adapters drive `waitForInput` directly against the same loopback trace server, so a renewal that omits the original work-session ID fails in every runtime model.

## Considered Options

- **A bundler or TypeScript build (`tsup`, `esbuild`, `tsc`):** Adds generated artifacts, a build dependency, and a CI step that contradicts the repo's zero-dependency Node 22 runtime footprint.
- **A separately published `@forge-orbit/shared` package:** Forces every Harness installation to resolve and install a runtime dependency, and breaks marketplaces that copy one Integration directory standalone.
- **Let each In-Process Integration copy the wait logic:** Repeats the exact lease-fence code that the 432-trace checker protects and invites drift between Pi, OpenCode, and the six bridges.
- **Keep `waitForInput` inside `mcp-stdio.mjs`:** Forces in-process packages to import a stdio entrypoint, which starts a readline loop against `process.stdin` and mixes CLI plumbing with native SDK code.

## Consequences

- ADR 0002 continues to govern the Bridge Integrations, but its three-module list is extended by this ADR: `inbox-wait.mjs` is now a fourth canonical bridge module and the single source of truth for the `/mcp` caller and the lease fence.
- Pi and OpenCode inherit the ADR 0001 non-mixing Credential Source and the ADR 0003 monorepo split without a second implementation.
- The release packager, manifest validation, and the inbox-claim checker all enforce both tiers, so adding an In-Process Integration requires no new packaging or verification branch.
- Changes to `waitForInput`, claim inspection, renewal arguments, or the `/mcp` transport now require a `pnpm sync:shared` run, `pnpm test`, and both scratch-break proofs in the inbox-claim skill.

## Wave 3 extension: Python In-Process Integrations

Wave 3 adds the Hermes Agent Integration (`harnesses/hermes/`), which loads in-process through Hermes's native Python plugin system. It follows the same tier contract without adopting the JavaScript runtime:

- **Package shape.** A Python In-Process Integration is a `harnesses/<id>/` directory with `plugin.yaml`, `__init__.py` exposing `register(ctx)`, and its own standard-library Python modules (no third-party packages). Hermes declares `requires-python = ">=3.10"` and an optional `hermes_agent.plugins` entry point in `pyproject.toml`.
- **Discovery and sync.** `scripts/sync-shared.mjs` recognizes JS In-Process Integrations by `package.json` + `src/` and Python In-Process Integrations by `plugin.yaml` + `__init__.py`. Only JS packages receive `src/shared/`; Python packages keep their own stdlib `credentials.py`, `hooks.py`, and `wait_tool.py`, so `sync:shared` must never write into them.
- **Packaging.** `scripts/package-release.mjs` classifies both languages as `in-process`, stages standalone bundles, excludes Python `tests/`, `__pycache__/`, `*.pyc`, and `test_*.py`, and rejects bundle-escaping Python imports and quoted paths like it does for JS.
- **Formal verification.** `node .agents/skills/verify-inbox-claim/scripts/check.mjs` auto-discovers `harnesses/*/wait_tool.py` and drives `wait_for_input` through `scripts/python-adapter.py` against the same 432-trace loopback server. A renewal that omits the original work-session ID fails the Python adapter exactly as it fails every JS adapter.
- **CI.** Hermes tests run in an isolated Python job (`python3 -m unittest`) alongside the zero-dependency Node 22 job, matching the isolated In-Process CI split in ADR 0003. Zero-dependency here means the Python standard library only, with no pip install step.

Python In-Process Integrations do not receive `in-process-adapter.mjs` behavior by accident: their adapter must import the plugin directory as a package, use the same loopback trace fixture, and keep the same lease-fence semantics.

## Wave 4 extension: installer CLI

The publishable installer in `packages/installer/` (`@forge-orbit/orrery-integrations`) reuses the same in-process core. `scripts/sync-shared.mjs` copies `credentials.mjs`, `inbox-wait.mjs`, and `hook-runtime.mjs` verbatim into `packages/installer/src/shared/`, and both the test suite and `scripts/package-release.mjs` enforce byte-for-byte parity with `shared/` before packaging. The installer's only runtime dependency is `@clack/prompts`, loaded lazily for a real TTY; its credential writer, `/mcp` verifier, and adapters remain Node 22 built-ins plus the synced core.
