# Human inbox replies

## Sub-features

- The agent opens an inbox question and Orrery sends a notification.
- The installed wait tool receives the reply and retains the original work session until completion.
- Every local bridge and the Devin Cloud remote endpoint complete one real reply in the drive.

## How to get to it (user POV)

Have an agent claim an issue, call `ask_for_input`, and use `orrery_wait_for_input`. Answer the question in the Orrery inbox while the CLI is running.

## Driving it with the installed-package smoke test

Run `scripts/verify.sh drive "$RUN_DIR"` from the main skill. The smoke answers through the seeded human and then checks the issue body, status, and `needsInput`:

- **Codex**: the native app-server calls the installed bridge through `orrery_wait_for_input`.
- **Claude Code, Antigravity, Cursor, Devin, Gemini CLI**: the drive spawns each local `mcp-stdio.mjs` from the CLI install location when available, otherwise from the package, calls `orrery_wait_for_input`, and verifies the reply. The bridge is the artifact under test; the CLI or model path may be unavailable.
- **Devin Cloud**: the remote Streamable HTTP endpoint has no `orrery_wait_for_input`; the drive follows the bundled workflow skill and polls `list_issue_questions` until the human answers. No `devin` CLI is required.

Require the coverage table's `inbox=pass` for every local Integration and for Devin Cloud, plus the associated Mailpit message in `notification.json`.

## Gotchas

Mailpit must be started and seeded as the run's relay. The smoke exercises the inbox answer API and the installed MCP bindings.

Codex uses a scripting client that selects the installed wait tool through the app-server. The other local harnesses use the installed bridge directly because their model calls can be blocked by account or provider limits; the direct bridge flow still validates the packaged wait implementation, the credential source, and the real Orrery lease.
