# Orrery Integrations

Run `pnpm test` (or `npm test`) from the repo root. The suite is zero-dependency on Node 22+ and executes real packaged MCP and lifecycle-hook contracts against loopback mock Orrery servers.

Wave 1 ships six Bridge Integrations — `harnesses/{antigravity,claude-code,codex,cursor,devin,gemini-cli}/` — plus the Devin Cloud Cloud MCP Integration in `harnesses/devin-cloud/`. Wave 2 ships two zero-dependency ESM In-Process Integrations — `harnesses/pi/` (`@forge-orbit/pi-orrery`) and `harnesses/opencode/` (`@forge-orbit/opencode-orrery`). Wave 3 ships the zero-dependency Python 3.10+ In-Process Integration in `harnesses/hermes/` (`orrery-hermes`). Every Integration's `runKey.harness` matches its directory name.

Bridge Integrations run on four canonical zero-dependency modules in `shared/` (`credentials.mjs`, `inbox-wait.mjs`, `mcp-stdio.mjs`, `hook-runtime.mjs`). JS In-Process Integrations run on the three in-process core modules (`credentials.mjs`, `inbox-wait.mjs`, `hook-runtime.mjs`). Hermes uses only the Python standard library and its own `credentials.py`, `hooks.py`, and `wait_tool.py`; `pnpm sync:shared` must leave it untouched. Edit `shared/`, then run `pnpm sync:shared` to copy the JS modules verbatim into every Bridge Integration's `scripts/` and every JS In-Process Integration's `src/shared/` directory. The tests check byte-for-byte parity, so a stale copy fails. Each `scripts/report-hook.mjs` stays a thin pure event mapper plus a declared `--stdout` contract.

Hermes tests run separately with zero third-party packages: `python3 -m unittest discover -s harnesses/hermes/tests -p 'test_*.py' -v`. CI runs both the Node 22 suite and the Python 3.12 suite.

Release packaging is zero-dependency too. `pnpm run package:release` (or `node scripts/package-release.mjs [--out <dir>]`, default `dist/release`) refuses to run while a bundled JS shared runtime has drifted, then stages clean standalone bundles for all 10 Integrations plus deterministic `.tar.gz` archives and `SHA256SUMS` without calling external `tar` or `zip`. Python `tests/`, `__pycache__/`, and `*.pyc` are excluded from the Hermes bundle. `dist/` is gitignored.

Follow [CODING_STANDARDS.md](CODING_STANDARDS.md), [GLOSSARY.md](GLOSSARY.md), and `docs/adr/`.

For changes to marketplace manifests, credentials, lifecycle hooks, or inbox replies, run the [installed-package verification skill](.agents/skills/verify-orrery-integrations/SKILL.md). For changes to inbox wait or lease renewal, also run the [inbox claim verification skill](.agents/skills/verify-inbox-claim/SKILL.md); `node .agents/skills/verify-inbox-claim/scripts/check.mjs` must pass 432 traces for each of the six Bridge Integrations, every synced `shared/inbox-wait.mjs` copy (including Pi and OpenCode), and the Python `harnesses/hermes/wait_tool.py`.

## Agent skills

### Issue tracker

Use GitHub Issues in `forge-orbit/orrery-integrations`. See [issue tracker](docs/agents/issue-tracker.md).

### Triage labels

Use the five default roles. See [triage labels](docs/agents/triage-labels.md).

### Domain docs

Use a single context with root `GLOSSARY.md` and `docs/adr/`. See [domain docs](docs/agents/domain.md).
