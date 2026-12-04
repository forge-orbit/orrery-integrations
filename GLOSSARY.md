# Orrery Integrations

Installable bundles that connect AI coding harnesses to Orrery for lifecycle run reporting and `/mcp` project tooling.

## Language

**Harness**:
An AI coding agent runtime, CLI, or IDE that executes coding sessions and connects to Orrery (for example, Claude Code, Codex CLI, Cursor, Devin Local, Gemini CLI, Antigravity, Pi, OpenCode, or Hermes).
_Avoid_: Client, agent tool, editor

**Integration**:
An installable Orrery bundle that connects a specific Harness to Orrery. Use a Harness's own native noun (such as plugin or extension) only when referring to its manifest format or CLI commands.
_Avoid_: Plugin, extension, adapter, package (when speaking generically across harnesses)

**Bridge Integration**:
An Integration built from out-of-process lifecycle command hooks and a local stdio MCP proxy rather than in-process Harness SDK code.
_Avoid_: Stdio plugin, shell adapter, shim

**In-Process Integration**:
An Integration loaded directly inside a Harness's native SDK runtime to subscribe to lifecycle events, register Orrery's remote `/mcp` endpoint, and expose inbox wait tools without a stdio proxy.
_Avoid_: Native plugin, SDK adapter

**Cloud MCP Integration**:
A direct connection from a hosted cloud Harness to Orrery's remote `/mcp` endpoint using explicit check-in tools, without local lifecycle hooks or a stdio proxy.
_Avoid_: Remote-only plugin, hosted adapter

**Credential Source**:
The single origin from which an Integration resolves Orrery connection details—either the process environment or the local Orrery config file referencing a separate secret key file—strictly isolated so values from the two origins are never combined.
_Avoid_: Auth config, env fallback, secret store
