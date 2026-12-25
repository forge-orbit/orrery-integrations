---
name: orrery-workflow
description: Report Devin Cloud session progress, structured planSteps, and project knowledge to Orrery. Use when a Devin Cloud session starts work on an Orrery issue, searches or tags project knowledge, needs a human decision, or finishes, so the run appears live in Orrery.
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

Before editing, orient with `list_knowledge` using `projectId`, optional `q` (max 500 chars; blank
`q` is ignored; ranked full-text search across title and body; trashed entries excluded), and
optional `tag` / `tags` (up to 10 normalized slug tags with AND semantics). Issue labels remain
curated and project-scoped; knowledge entries use free-form slug tags.

## 2. Claim the issue you are working on

Call `claim_issue` with the `issueId` and the `runId` from step 1. Keep the returned `session.id`;
the progress and inbox tools below need it. Do not claim an issue another run already holds.

## 3. Check in while you work

Call `orrery_run_checkin` with `event: "run_heartbeat"` and the same `runKey` at meaningful
points: after each significant step, after a long build or test run, and before you start
something that will take a while. This keeps the run from expiring as stale.

## 4. Ask for a human decision instead of guessing

When you need a decision only a human can make:

1. Call `ask_for_input` with `issueId`, `runId`, your `question`, and a **required** concrete
   `proposedFallback` (non-empty string, max 20,000 chars; only a human may authorize it). Do not
   assume a hardcoded 1-hour deadline: read `responseDeadlineAt`, which reflects the workspace's
   configurable `questionDeadlineMinutes` (`5..10080`, default `60`).
2. Poll the answer with `list_issue_questions` for that `issueId` until the question's `status`
   is no longer `open`. Polling is the only way to read an answer from a Devin Cloud session:
   `orrery_wait_for_input` is synthesized by the local stdio bridge and does not exist on
   Orrery's remote `/mcp` endpoint. If the claim lease is close to expiry while you poll, renew
   it with `renew_claim` and the `issueId` and `sessionId` that `claim_issue` returned.
3. Read `question.answer` and act on it. If the status is `paused`, only a human can answer:
   keep polling or report that you are blocked. If it is `fallback_used`, use
   `question.authorizedFallback` as the authorized answer.
4. Honor `stopRequested` if it is set: stop working and finish the session.

Keep the session running while you wait. A Devin Cloud session that exits loses the answer.

## 5. Report progress and knowledge

Keep the issue current as you work:

- Call `update_issue` to record what you changed, and set the issue status when the work reaches a
  new state. Report progress as you go, not only at the end.
- Call `report_progress` with `issueId`, a concise `summary`, your `sessionId` (to fence delayed
  reports from an expired session), and structured `planSteps` whenever your plan or todo list
  changes (skill-guided; Devin Cloud has no local lifecycle hooks):
  - Optional field: `planSteps?: { title: string; status: "done" | "now" | "next" }[]` (max 50
    steps; trimmed `title` length `1..500`; returned on `WorkSession.planSteps`, nullable).
  - Map statuses as: `completed` / `done` -> `"done"`, `in_progress` / `now` -> `"now"`,
    `pending` / `next` -> `"next"`.
  - Always send the **full current plan snapshot** (not partial diffs). An explicit MCP
    `report_progress` with `planSteps` sets `plan_steps_source = 'mcp'`, fencing runner ACP stream
    chunks from overwriting it afterward.
  - Check `stopRequested`, `stopRequestedAt`, and `stopReason` on every `report_progress` response
    and stop promptly if requested.
  - Note: even if a server's `report_progress` tool description does not mention `planSteps`,
    follow this input schema.
- Save durable findings with `create_knowledge` / `update_knowledge` using optional `tags`: up to
  10 **distinct** lowercase slug tags matching `/^[a-z0-9][a-z0-9-]{0,47}$/`. Omitting `tags` on
  `update_knowledge` leaves existing tags unchanged.

## 6. Close out

1. Call `stop_session` with `issueId`, the `sessionId` from step 2 (fences delayed completion from
   an interrupted session), and the `outcome`: `"review"` (non-terminal handoff with
   `closedAt: null`), `"done"` (closes the issue and unblocks dependents; requires Contribute or
   Manage), `"released"` (gives up the claim and returns an `in_progress` issue to `todo`), or
   `"completed"`.
2. Call `orrery_run_checkin` with `event: "run_ended"`, `runKey: null`, and the `runId`.

Do both even when the work failed or was abandoned, so Orrery never shows a run as still active.

When a human sends an issue back from Review, Orrery moves it atomically to `todo` (ready to
claim), never `in_progress`.

## Rules

- Never invent a `runId`, `sessionId`, `issueId`, or `questionId`. Use only values a tool returned.
- Never put an API key, token, or other credential into a tool argument, an issue body, or a comment.
- Never copy conversation transcripts, prompts, tool inputs, or tool outputs into Orrery. Report
  what you did and what you decided.
- Orrery HTTP APIs have no `/v1` prefix (for example, claim renewal is
  `POST /api/issues/{issueId}/work-sessions/renew`).
- Device enrollment `UserCode` values are 8-character `XXXX-XXXX` codes (never 12-character
  `ORRY-XXXX-XXXX`).
- Do not expect session pause/resume, push notifications, or CI auto-accept.
- If a tool returns an error, report the failure in the issue and stop rather than retrying blindly.
