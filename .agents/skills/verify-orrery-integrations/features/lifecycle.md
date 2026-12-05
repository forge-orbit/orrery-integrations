# Run lifecycle reporting

## Sub-features

- Codex reports start, heartbeat, and end for one native session.
- Claude Code, Antigravity, and Gemini CLI report an ended run with their native session identity when their CLI is available.
- Every Integration's packaged hook command is also exercised directly against real Orrery, so lifecycle coverage does not depend on installing every harness.
- Devin Cloud uses explicit `orrery_run_checkin`, not lifecycle hooks.

## How to get to it (user POV)

Trust the Orrery hooks in the harness. Run a short prompt and exit the CLI. Open the workspace runs view in Orrery to find the conversation. If the harness CLI is not installed, the drive still runs its packaged hook command with a realistic payload.

## Driving it with the installed-package smoke test

Run `scripts/verify.sh drive "$RUN_DIR"` from the main skill. In `installed.log`, read the coverage table and the adjacent success lines:

| Integration | Evidence |
| --- | --- |
| `codex` | `ORRERY_HOOK_TRACE` shows accepted `run_started`, `run_heartbeat`, and `run_ended` |
| `claude-code` | the hook trace and run inventory show an ended `claude-code` run |
| `antigravity` | the CLI hook trace shows all three events, or the packaged hook artifact reports the ended run |
| `cursor` | the packaged hook artifact reports `sessionStart` and `sessionEnd` |
| `devin` | the packaged hook artifact reports `SessionStart` and `SessionEnd`; Devin's print and ACP modes did not fire plugin hooks in the verification environment |
| `gemini-cli` | the CLI hook trace shows start and end, or the packaged hook artifact reports the ended run |
| `devin-cloud` | explicit `orrery_run_checkin` start and end calls from the remote workflow |

`package` and `artifact` mean the packaged hook command and the real Orrery endpoint were exercised directly because the harness CLI was absent, signed out, or did not dispatch the event in the available mode. Treat that as package verification, not as proof that the harness's own dispatcher fired.

## Gotchas

The Codex smoke trusts hooks from the checkout under test for that invocation. The normal install requires hook review. Claude Code's gate reads the recorded run through the human REST session.

Provider quota and account policy can block the model call without blocking hooks. The smoke separates those outcomes; do not report the run as failed when the table says `package`, `registration`, or `artifact` for the blocked dimension.
