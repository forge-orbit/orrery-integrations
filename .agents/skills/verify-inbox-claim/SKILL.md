---
name: verify-inbox-claim
description: Check the Orrery Integrations inbox wait lease fence. Use when changing orrery_wait_for_input, claim inspection, or renewal arguments in any MCP bridge or In-Process Integration.
---

# Verify the inbox claim fence

A delayed inbox wait must send its original work-session ID when it renews. A replacement claim could otherwise stay alive because of an older wait.

## Run the check

Run from the integrations repo root with Node 22 or later. The first verification used Node 26.13.1.

```sh
node .agents/skills/verify-inbox-claim/scripts/check.mjs
```

Require 432 traces per adapter. With no arguments, the checker auto-discovers:

- every `harnesses/*/scripts/mcp-stdio.mjs` Bridge Integration (sorted alphabetically),
- `shared/inbox-wait.mjs` plus any `harnesses/*/src/shared/inbox-wait.mjs` JS In-Process Integration copy, and
- every `harnesses/*/wait_tool.py` Python In-Process Integration (`harnesses/hermes/wait_tool.py`).

Each JS In-Process copy is driven directly through `waitForInput` against the exact same 432-trace loopback server. Each Python copy is driven through `wait_for_input` by `scripts/python-adapter.py`, which speaks the checker's newline-delimited JSON-RPC protocol. The check must report both accepted renewals and refused stale renewals. A failure prints the first failing traces in request order.

## Bound and mapping

The checker runs the real Bridge Integration `mcp-stdio.mjs` as a subprocess, imports the JS In-Process `inbox-wait.mjs` through `scripts/in-process-adapter.mjs`, or imports the Python `wait_tool.py` through `scripts/python-adapter.py`. A loopback server supplies a finite set of Orrery MCP replies. The check runs locally with Node 22+ and, for Hermes, Python 3.10+.

Each adapter runs all combinations of nine replacement schedules, four question outcomes, question ownership, stop request state, and three lease ages. A replacement can occur before the question read, before claim inspection, before renewal applies, or after renewal. It can belong to the same run or a different run. The ninth schedule keeps the original claim. The lease is `fresh` (240s out), `due` (30s out), or `missing` (`leaseExpiresAt: null`).

- `waitForInput` reads the question through `list_issue_questions`. A question for another run or a closed question does not trigger a renewal.
- `resume_work_session` reports the live claim or the expired original. A different session or a stop request does not trigger a renewal.
- `waitForInput` renews when `!Number.isFinite(leaseExpiresAt) || leaseExpiresAt - now() < renewThresholdMs` (120s by default), so both `due` and `missing` must attempt a renewal and `fresh` must not.
- The wait sends `renew_claim` with the work-session ID from the original wait request. Model the server as comparing that ID against the live claim when renewal applies. The fixture treats an omitted ID as an unfenced renewal, as documented by the server contract.

The check covers one wait, at most one replacement, and the protocol boundary. The real server's database transaction, clock, and lease expiry are outside this check. Run [installed-package verification](../verify-orrery-integrations/SKILL.md) for the real inbox path. Use Orrery's formal skill for the server's claims and leases.

## Prove the check catches a break

Prove all three adapter shapes before trusting a pass.

1. Copy one shipped bridge's `scripts/` directory to a scratch directory. Remove the `sessionId` field from the arguments passed to `renew_claim` in the scratch `inbox-wait.mjs` (the bridge's `mcp-stdio.mjs` imports it). Pass the copied `mcp-stdio.mjs` to the checker. Require failure with a trace where the server renewed the replacement session.
2. Copy `shared/inbox-wait.mjs` and its `shared/credentials.mjs` import to a scratch directory. Remove the `sessionId` field from the arguments passed to `renew_claim` in the scratch `inbox-wait.mjs`. Pass the scratch file directly to the checker. Require failure with `replacement-session` renewed on both `due` and `missing` leases.
3. Copy `harnesses/hermes/` to a scratch directory. Remove `"sessionId": ids["sessionId"]` from the arguments passed to `renew_claim` in the scratch `wait_tool.py`. Pass the scratch `wait_tool.py` to the checker. Require exactly 10 failing traces, including `replacement-session` renewed on both `due` and `missing` leases.

Delete the scratch copies and rerun the normal command. Copy the whole `scripts/` directory, not just `mcp-stdio.mjs`: the bridge imports `./credentials.mjs` and `./inbox-wait.mjs` from its own directory. The Python copy must keep `credentials.py` beside `wait_tool.py` because the adapter imports the directory as a package.

## Coverage record

Synced to integrations commit `c65b702` for the shared runtime. Covered code is `waitForInput`, `createMcpClient`, and `parseMcpResponse` in `shared/inbox-wait.mjs`, plus the Python `wait_for_input`, `McpClient`, and `parse_mcp_response` in `harnesses/hermes/wait_tool.py`. `node scripts/sync-shared.mjs` copies the JS module verbatim into every Bridge Integration's `harnesses/*/scripts/inbox-wait.mjs` (currently six Bridge Integrations: `antigravity`, `claude-code`, `codex`, `cursor`, `devin`, and `gemini-cli`; `devin-cloud` is a remote Cloud MCP Integration with no local stdio bridge) and into every JS In-Process Integration's `harnesses/*/src/shared/inbox-wait.mjs` (currently two: `opencode` and `pi`). Hermes keeps its own standard-library port at `harnesses/hermes/wait_tool.py`; `sync:shared` must not touch it. That gives 10 checked adapters: six bridges, `shared/inbox-wait.mjs`, two JS In-Process copies, and Hermes. Edit `shared/` and `harnesses/hermes/wait_tool.py` together, never a bundled JS copy. Inspect changes to these functions and to the server's `renew_claim` contract before trusting a pass. When semantics change, update the trace fixture, rerun the check and all three scratch breaks, and then update the sync commit. Use `/maintain-formal-verification-skill` to reconcile later changes.
