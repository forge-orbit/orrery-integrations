# Orrery Integrations feature map

Use `scripts/verify.sh drive "$RUN_DIR"` from the main skill. One drive covers the installed packages and the three features below across every shipped Integration.

| Integration | Installed MCP and credentials | Run lifecycle reporting | Human inbox replies |
| --- | --- | --- | --- |
| `codex` | marketplace install, native tool call | exec hook trace | app-server wait |
| `claude-code` | marketplace install, plugin server connected in init | hook trace and run inventory | installed plugin bridge |
| `antigravity` | CLI install, or package-only validation and bridge | CLI hook trace, or packaged hook artifact | packaged bridge |
| `cursor` | package-only manifest and bridge | packaged hook artifact | packaged bridge |
| `devin` | CLI install, or package-only validation and bridge | packaged hook artifact | packaged bridge |
| `gemini-cli` | CLI install, or package-only validation and bridge | CLI hook trace, or packaged hook artifact | packaged bridge |
| `devin-cloud` | remote Streamable HTTP `/mcp` | explicit check-in | polled reply |

You do not need every harness CLI installed. A missing CLI takes the package-only path: the drive validates the manifest and runs the real packaged hook and MCP commands against disposable Orrery. Set `ORRERY_SMOKE_PACKAGE_ONLY=all` to force that path for the optional harnesses even when their CLIs are present.

- [Installed MCP and credentials](installed-mcp.md)
- [Run lifecycle reporting](lifecycle.md)
- [Human inbox replies](inbox.md)
