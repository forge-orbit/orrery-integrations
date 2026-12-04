# Synced zero-dependency shared runtime for Bridge Integrations

Status: accepted

Bridge Integrations (`claude-code`, `codex`, `cursor`, `devin`, `gemini-cli`, `antigravity`) share three canonical zero-dependency Node 22 modules in `shared/`—`credentials.mjs`, `mcp-stdio.mjs`, and `hook-runtime.mjs`—which are copied verbatim into each harness's `scripts/` directory via `node scripts/sync-shared.mjs` and verified byte-for-byte in `npm test`. Each harness's `scripts/report-hook.mjs` stays a small, pure event mapper and stdout formatter that imports `./hook-runtime.mjs`.

## Considered Options

- **Cross-directory relative imports (`../../shared/...`)**: Impossible at runtime because harness marketplaces and CLI installers copy each `harnesses/<name>/` directory standalone into a user's machine.
- **Bundler (`esbuild` / `tsup`)**: Adds external dependencies, a build step, and generated artifacts to CI, violating the repo's zero-dependency Node 22 runtime footprint.
- **Manual per-harness duplication**: Already caused drift between `claude-code` and `codex` hook defaults and does not scale cleanly to six Bridge Integrations.

## Consequences

- Root `npm test` remains zero-dependency with no install or build step while enforcing single-source-of-truth parity across every Bridge Integration.
- End-to-end subprocess contract tests in `npm test` spawn each harness's packaged MCP command and `hooks.json` entrypoints in their real working directories, guaranteeing that relative `./` imports, harness-specific stdout JSON contracts, and fail-open behavior work as installed.
