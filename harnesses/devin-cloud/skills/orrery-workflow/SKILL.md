---
name: orrery-workflow
description: Report Devin Cloud session progress to Orrery. Use when a Devin Cloud session starts work on an Orrery issue, needs a human decision, or finishes, so the run appears live in Orrery.
---

# Orrery workflow for Devin Cloud

Devin Cloud sessions have no local lifecycle hooks, so this skill replaces them with explicit
check-ins. Call the Orrery MCP tools yourself at the points below. Do not wait for a hook to do it.

The MCP server is named `orrery`, so its tools appear as `mcp__orrery__<tool>`.

## 1. Check in when the session starts work

Call `orrery_run_checkin` once at the start of the session, before touching any issue:

- `event`: `"run_started"`
- `runKey`: `{ "harness": "devin", "nativeSessionId": "<a stable id for this session>" }`

Keep the returned `runId` for the rest of the session. Reuse the same `runKey` on every later
check-in so Orrery correlates them onto one run.

## 2. Claim the issue you are working on

Call `claim_issue` with the `issueId` and the `runId` from step 1. Keep the returned `session.id`;
the inbox tools below need it. Do not claim an issue another run already holds.

## 3. Check in while you work

Call `orrery_run_checkin` with `event: "run_heartbeat"` and the same `runKey` at meaningful
points: after each significant step, after a long build or test run, and before you start
something that will take a while. This keeps the run from expiring as stale.

## 4. Ask for a human decision instead of guessing

When you need a decision only a human can make:

1. Call `ask_for_input` with the `issueId`, the `runId`, your question, and an optional
   `proposedFallback`.
2. Poll the answer with `list_issue_questions` for that `issueId` until the question's `status`
   is no longer `open`. Polling is the only way to read an answer from a Devin Cloud session:
   `orrery_wait_for_input` is synthesized by the local stdio bridge and does not exist on
   Orrery's remote `/mcp` endpoint. If the claim lease is close to expiry while you poll, renew
   it with `renew_claim` and the `issueId` and `sessionId` that `claim_issue` returned.
3. Read `question.answer` and act on it. If the status is `paused`, only a human can answer:
   keep polling or report that you are blocked. If it is `fallback_used`, use
   `question.fallback` as the authorized answer.
4. Honor `stopRequested` if it is set: stop working and finish the session.

Keep the session running while you wait. A Devin Cloud session that exits loses the answer.

## 5. Report progress on the issue

Keep the issue current as you work: call `update_issue` to record what you changed, and set the
issue status when the work reaches a new state. Report progress as you go, not only at the end.

## 6. Close out

1. Call `stop_session` with the `issueId`, the `sessionId` from step 2, and the outcome
   (`"done"`, or the outcome that matches what actually happened).
2. Call `orrery_run_checkin` with `event: "run_ended"`, `runKey: null`, and the `runId`.

Do both even when the work failed or was abandoned, so Orrery never shows a run as still active.

## Rules

- Never invent a `runId`, `sessionId`, `issueId`, or `questionId`. Use only values a tool returned.
- Never put an API key, token, or other credential into a tool argument, an issue body, or a comment.
- Never copy conversation transcripts, prompts, tool inputs, or tool outputs into Orrery. Report
  what you did and what you decided.
- If a tool returns an error, report the failure in the issue and stop rather than retrying blindly.
