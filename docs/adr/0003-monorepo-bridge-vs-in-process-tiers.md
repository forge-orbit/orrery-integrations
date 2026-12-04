# Single monorepo split by Integration runtime model and rollout waves

Status: accepted

All Orrery Integrations live under `harnesses/<id>/` inside `forge-orbit/orrery-integrations`, with `runKey.harness` matching `<id>` 1:1 (`claude-code`, `codex`, `cursor`, `devin`, `gemini-cli`, `antigravity`, `pi`, `opencode`, `hermes`), plus `harnesses/devin-cloud/` as a Cloud MCP Integration for Devin Cloud. Root `npm test` remains zero-dependency on Node 22 for all Bridge Integrations; In-Process Integrations (TypeScript/npm for Pi and OpenCode, Python for Hermes) run in isolated CI jobs when introduced.

## Considered Options

- **One repository per harness**: Splits shared contract testing, credential semantics, and release coordination across 9+ repositories.
- **Force every harness through `mcp-stdio.mjs` and shell hooks**: Worse UX and reliability on Pi, OpenCode, and Hermes, which natively support in-process lifecycle events, programmatic HTTP MCP registration, and native `orrery_wait_for_input` tools.
- **Local-clone-only installs for root-manifest harnesses**: Poor end-user UX for Gemini CLI and Antigravity, whose Git URL installers expect a manifest at repository root.

## Consequences

- Rollout proceeds in three waves: Wave 1 (shared credential contract + `cursor`, `devin`/`devin-cloud`, `gemini-cli`, `antigravity`), Wave 2 (`pi`, `opencode`), Wave 3 (`hermes`, alongside `#3` TUI installer once the shared credential contract is live).
- Every Bridge Integration ships Marketplace-ready metadata (logo, manifest, README) and the zero-dependency release packager (`scripts/package-release.mjs`, run via `pnpm run package:release`) so root-manifest harnesses can be published cleanly to official marketplaces or release artifacts without splitting source of truth.
