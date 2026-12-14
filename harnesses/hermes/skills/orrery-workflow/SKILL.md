---
name: orrery-workflow
description: Work with Orrery issues, projects, and human-in-the-loop inbox decisions through Orrery MCP tools. Use when picking up or claiming an Orrery issue, updating issue progress, asking a human for input and waiting for the reply, or closing an active work session.
---

# Orrery workflow

Your local Harness hooks already report this session's run lifecycle to Orrery automatically. Use Orrery's MCP tools for issue tracking, claims, and human decisions.

## 1. Orient on the issue

Read the real workspace state before acting: use Orrery's read tools (`list_projects`, `get_issue`, and related listing tools) to locate the target `issueId` and check its current status and claim state.

## 2. Claim before editing

Call `claim_issue` for the target `issueId` before changing code or status. Keep the returned `session.id` (`sessionId`) and `runId` for the rest of the session — inbox waits and session closeout require those exact IDs. Skip issues already claimed by another active run.

## 3. Keep the issue current

Call `update_issue` as work progresses to record concrete changes, decisions, and status transitions. Update at meaningful milestones rather than only at the end.

## 4. Ask a human instead of guessing

When a decision requires human input:

1. Call `ask_for_input` with `issueId`, `runId`, a concise `question`, and an optional `proposedFallback`.
2. Call `orrery_wait_for_input` with `issueId`, the returned `question.id` (`questionId`), `runId`, and your original `sessionId`.
3. While the returned question `status` is `open`, call `orrery_wait_for_input` again in the same turn. Each wait lasts up to 20 seconds and automatically renews your claim lease using your original `sessionId`. Keep the Harness running while waiting; if the session exits, resume with `resume_work_session` before continuing.
4. Act on the resolved state:
   - `answered`: follow `question.answer`.
   - `fallback_used`: use `question.fallback` as the authorized answer.
   - `paused`: stop and wait for a human reply, or report that you are blocked.
   - `stopRequested`: stop working immediately and proceed to step 5.

## 5. Close out cleanly

Call `stop_session` with `issueId`, `sessionId`, and the `outcome` that reflects what happened (for example `"done"`). Always close the session — even when work failed, hit a blocker, or was stopped — so Orrery releases the claim.

## Rules

- Use only IDs (`issueId`, `runId`, `sessionId`, `questionId`) returned by Orrery tools; never invent or guess one.
- Keep API keys, tokens, credentials, raw conversation transcripts, prompts, and raw tool outputs out of Orrery tool arguments, issue bodies, and comments. Write concise summaries of what changed and what was decided.
- If an Orrery tool returns an error, record the failure concisely and stop rather than retrying blindly.
