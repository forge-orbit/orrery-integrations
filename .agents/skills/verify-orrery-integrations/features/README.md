# Orrery Integrations feature map

Use `scripts/verify.sh drive "$RUN_DIR"` from the main skill. One drive covers the installed packages and the three features below across every shipped Integration.

| Integration | Installed MCP and credentials | Run lifecycle reporting | Human inbox replies |
| --- | --- | --- | --- |
| `codex` | app-server native tool call | exec hook trace | app-server wait |
| `claude-code` | plugin server connected in init | hook trace and run inventory | installed plugin bridge |
| `antigravity` | plugin install and prompt call or registration | CLI hook trace or hook artifact | installed plugin bridge |
| `cursor` | plugin manifest, or model path when signed in | hook artifact | plugin directory bridge |
| `devin` | plugin install and prompt call or registration | hook artifact | installed bridge |
| `gemini-cli` | extension install and `mcp list` Connected | CLI hook trace | installed extension bridge |
| `devin-cloud` | remote Streamable HTTP `/mcp` | explicit check-in | polled reply |

- [Installed MCP and credentials](installed-mcp.md)
- [Run lifecycle reporting](lifecycle.md)
- [Human inbox replies](inbox.md)
