# Orrery Integrations

Run `pnpm test` from the repo root. Bridge Integrations run on three canonical zero-dependency modules in `shared/` (`credentials.mjs`, `mcp-stdio.mjs`, `hook-runtime.mjs`). Edit `shared/`, then run `pnpm sync:shared` to copy them verbatim into every `harnesses/*/scripts/` directory. The tests check byte-for-byte parity, so a stale copy fails. Follow [CODING_STANDARDS.md](CODING_STANDARDS.md), [GLOSSARY.md](GLOSSARY.md), and `docs/adr/`.

For changes to marketplace manifests, credentials, lifecycle hooks, or inbox replies, run the [installed-package verification skill](.agents/skills/verify-orrery-integrations/SKILL.md). For changes to inbox wait or lease renewal, also run the [inbox claim verification skill](.agents/skills/verify-inbox-claim/SKILL.md).

## Agent skills

### Issue tracker

Use GitHub Issues in `forge-orbit/orrery-integrations`. See [issue tracker](docs/agents/issue-tracker.md).

### Triage labels

Use the five default roles. See [triage labels](docs/agents/triage-labels.md).

### Domain docs

Use a single context with root `GLOSSARY.md` and `docs/adr/`. See [domain docs](docs/agents/domain.md).
