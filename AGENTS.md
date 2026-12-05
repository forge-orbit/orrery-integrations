# Orrery Integrations

Run `pnpm test` (or `npm test`) from the repo root. The suite is zero-dependency on Node 22+ and executes real packaged MCP and lifecycle-hook contracts against loopback mock Orrery servers.

Wave 1 ships six Bridge Integrations — `harnesses/{antigravity,claude-code,codex,cursor,devin,gemini-cli}/` — plus the Devin Cloud Cloud MCP Integration in `harnesses/devin-cloud/`. Wave 2 ships two zero-dependency ESM In-Process Integrations — `harnesses/pi/` (`@forge-orbit/pi-orrery`) and `harnesses/opencode/` (`@forge-orbit/opencode-orrery`). Every Integration's `runKey.harness` matches its directory name.

Bridge Integrations run on four canonical zero-dependency modules in `shared/` (`credentials.mjs`, `inbox-wait.mjs`, `mcp-stdio.mjs`, `hook-runtime.mjs`). In-Process Integrations run on the three in-process core modules (`credentials.mjs`, `inbox-wait.mjs`, `hook-runtime.mjs`). Edit `shared/`, then run `pnpm sync:shared` to copy them verbatim into every `harnesses/*/scripts/` and `harnesses/*/src/shared/` directory. The tests check byte-for-byte parity, so a stale copy fails. Each `scripts/report-hook.mjs` stays a thin pure event mapper plus a declared `--stdout` contract.

Release packaging is zero-dependency too. `pnpm run package:release` (or `node scripts/package-release.mjs [--out <dir>]`, default `dist/release`) refuses to run while a bundled shared runtime has drifted, then stages clean standalone bundles plus deterministic `.tar.gz` archives and `SHA256SUMS` without calling external `tar` or `zip`. `dist/` is gitignored.

Follow [CODING_STANDARDS.md](CODING_STANDARDS.md), [GLOSSARY.md](GLOSSARY.md), and `docs/adr/`.

For changes to marketplace manifests, credentials, lifecycle hooks, or inbox replies, run the [installed-package verification skill](.agents/skills/verify-orrery-integrations/SKILL.md). For changes to inbox wait or lease renewal, also run the [inbox claim verification skill](.agents/skills/verify-inbox-claim/SKILL.md); `node .agents/skills/verify-inbox-claim/scripts/check.mjs` must pass 432 traces for each of the six Bridge Integrations and for every synced `shared/inbox-wait.mjs` copy.

## Agent skills

### Issue tracker

Use GitHub Issues in `forge-orbit/orrery-integrations`. See [issue tracker](docs/agents/issue-tracker.md).

### Triage labels

Use the five default roles. See [triage labels](docs/agents/triage-labels.md).

### Domain docs

Use a single context with root `GLOSSARY.md` and `docs/adr/`. See [domain docs](docs/agents/domain.md).
