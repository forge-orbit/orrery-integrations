# Run lifecycle reporting

## Sub-features

- Codex reports start, heartbeat, and end for one native session.
- Claude Code, Antigravity, and Gemini CLI report an ended run with their native session identity.
- Devin and Cursor expose the installed hook artifact and its ended run; Cursor model sessions require a signed-in `cursor-agent`.
- Devin Cloud uses explicit `orrery_run_checkin`, not lifecycle hooks.

## How to get to it (user POV)

Trust the Orrery hooks in the harness. Run a short prompt and exit the CLI. Open the workspace runs view in Orrery to find the conversation.

## Driving it with the installed-package smoke test

Run `scripts/verify.sh drive "$RUN_DIR"` from the main skill. In `installed.log`, read the coverage table and the adjacent success lines:

| Integration | Evidence |
| --- | --- |
| `codex` | `ORRERY_HOOK_TRACE` shows accepted `run_started`, `run_heartbeat`, and `run_ended` |
| `claude-code` | the hook trace and run inventory show an ended `claude-code` run |
| `antigravity` | the hook trace shows all three events; when the provider blocks the model, the installed hook artifact reports the ended run instead |
| `cursor` | the installed hook artifact reports `sessionStart` and `sessionEnd` |
| `devin` | the installed hook artifact reports `SessionStart` and `SessionEnd`; Devin's print and ACP modes did not fire plugin hooks in the verification environment |
| `gemini-cli` | `ORRERY_HOOK_TRACE` shows `run_started` and `run_ended` even when the model call is blocked |
| `devin-cloud` | explicit `orrery_run_checkin` start and end calls from the remote workflow |

`artifact` means the installed hook command and the real Orrery endpoint were exercised directly because the harness did not dispatch the event in the available mode. Treat it as package verification, not as proof that the harness's own dispatcher fired.

## Gotchas

The Codex smoke trusts hooks from the checkout under test for that invocation. The normal install requires hook review. Claude Code's gate reads the recorded run through the human REST session.

Provider quota and account policy can block the model call without blocking hooks. The smoke separates those outcomes; do not report the run as failed when the table says `registration` or `artifact` for the blocked dimension.
