---
name: orrery-workflow
description: Work with Orrery issues, projects, knowledge entries, and human-in-the-loop inbox decisions through Orrery MCP tools. Use when picking up or claiming an Orrery issue, reporting progress or structured planSteps, searching or tagging project knowledge, asking a human for input and waiting for the reply, or closing an active work session.
---

# Orrery workflow

Your local Harness hooks already report this session's run lifecycle to Orrery automatically. Use Orrery's MCP tools for issue tracking, claims, structured plan progress, project knowledge, and human decisions.

## 1. Orient on the issue and project knowledge

Read the real workspace state before acting: use Orrery's read tools (`list_projects`, `get_issue`, and related listing tools) to locate the target `issueId` and check its current status and claim state.

Search existing project knowledge with `list_knowledge`:
- Pass `projectId`, optional `q` (max 500 characters; blank `q` is ignored; ranked full-text search across title and body; trashed entries excluded), and optional `tag` / `tags` (up to 10 normalized slug tags with AND semantics).
- Issue labels remain curated and project-scoped; knowledge entries use free-form slug tags.

## 2. Claim before editing

Call `claim_issue` for the target `issueId` before changing code or status. Keep the returned `session.id` (`sessionId`) and `runId` for the rest of the session — progress reporting, inbox waits, and session closeout require those exact IDs. Skip issues already claimed by another active run.

## 3. Keep the issue, plan, and knowledge current

- Call `update_issue` as work progresses to record concrete changes, decisions, and status transitions. Update at meaningful milestones rather than only at the end.
- Call `report_progress` with `issueId`, a concise `summary`, your `sessionId` (to fence delayed reports from an expired session), and structured `planSteps` whenever your plan or todo list changes (skill-guided — local lifecycle hooks never read or forward tool inputs):
  - Optional field: `planSteps?: { title: string; status: "done" | "now" | "next" }[]` (max 50 steps; trimmed `title` length `1..500`; returned on `WorkSession.planSteps`, nullable).
  - Map harness todo/plan statuses as: `completed` / `done` -> `"done"`, `in_progress` / `now` -> `"now"`, `pending` / `next` -> `"next"`.
  - Always send the **full current plan snapshot** (not partial diffs). An explicit MCP `report_progress` call with `planSteps` sets `plan_steps_source = 'mcp'`, fencing runner ACP stream chunks from overwriting it afterward.
  - Check `stopRequested`, `stopRequestedAt`, and `stopReason` on every `report_progress` response. If `stopRequested` is true, stop working promptly and proceed to step 5.
  - Note: even if a server's `report_progress` tool description does not mention `planSteps`, follow this input schema.
- Save durable findings with `create_knowledge` / `update_knowledge` using optional `tags`: up to 10 **distinct** lowercase slug tags matching `/^[a-z0-9][a-z0-9-]{0,47}$/`. Omitting `tags` on `update_knowledge` leaves existing tags unchanged.

## 4. Ask a human instead of guessing

When a decision requires human input:

1. Call `ask_for_input` with `issueId`, `runId`, a concise `question`, and a **required** concrete `proposedFallback` (non-empty string, max 20,000 chars; only a human may authorize it). Do not assume a hardcoded 1-hour deadline: read `responseDeadlineAt`, which reflects the workspace's configurable `questionDeadlineMinutes` (`5..10080`, default `60`).
2. Call `orrery_wait_for_input` with `issueId`, the returned `question.id` (`questionId`), `runId`, and your original `sessionId`.
3. While the returned question `status` is `open`, call `orrery_wait_for_input` again in the same turn. Each wait lasts up to 20 seconds and automatically renews your claim lease using your original `sessionId`. Keep the Harness running while waiting; if the session exits, resume with `resume_work_session` before continuing.
4. Act on the resolved state:
   - `answered`: follow `question.answer`.
   - `fallback_used`: use `question.authorizedFallback` as the authorized answer.
   - `paused`: stop and wait for a human reply, or report that you are blocked.
   - `stopRequested`: stop working immediately and proceed to step 5.

## 5. Close out cleanly

Call `stop_session` with `issueId`, `sessionId` (fences delayed completion from an interrupted session), and the `outcome` that reflects what happened: `"review"` (non-terminal handoff with `closedAt: null`), `"done"` (closes the issue and unblocks dependents; requires Contribute or Manage), `"released"` (gives up the claim and returns an `in_progress` issue to `todo`), or `"completed"`. Always close the session — even when work failed, hit a blocker, or was stopped — so Orrery releases the claim.

When a human sends an issue back from Review, Orrery moves it atomically to `todo` (ready to claim), never `in_progress`.

## Rules

- Use only IDs (`issueId`, `runId`, `sessionId`, `questionId`) returned by Orrery tools; never invent or guess one.
- Keep API keys, tokens, credentials, raw conversation transcripts, prompts, and raw tool outputs out of Orrery tool arguments, issue bodies, and comments. Write concise summaries of what changed and what was decided.
- Orrery HTTP APIs have no `/v1` prefix (for example, claim renewal is `POST /api/issues/{issueId}/work-sessions/renew`).
- Device enrollment `UserCode` values are 8-character `XXXX-XXXX` codes (never 12-character `ORRY-XXXX-XXXX`).
- Do not expect session pause/resume, push notifications, or CI auto-accept.
- If an Orrery tool returns an error, record the failure concisely and stop rather than retrying blindly.
