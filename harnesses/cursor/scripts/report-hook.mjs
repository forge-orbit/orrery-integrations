#!/usr/bin/env node
// Cursor (Grok Build) -> Orrery run reporting hook.
//
// Cursor invokes command hooks with one JSON object on stdin and reads JSON from
// stdout. This file is a thin, pure event mapper: stdin reading, credential
// resolution, transport, redaction, tracing, and stdout formatting live in the
// synced shared runtime (`./hook-runtime.mjs`).
//
// Two Cursor constraints shape the hook configuration rather than this mapper:
// permission hooks (`preToolUse`, `subagentStart`) fail closed on invalid or
// empty stdout, so `hooks/hooks.json` passes `--stdout=permission-allow`, and
// `stop`/`subagentStop` run from the workspace root, so every command resolves
// the script through `${CURSOR_PLUGIN_ROOT}`.
//
// It is deliberately non-blocking: a hook that cannot reach Orrery must never
// stop Cursor, and all diagnostics are opt-in and redacted. The key is read at
// run time and is never part of the request body, a log line, or a committed file.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOOK_SCHEMA,
  hookEndpoint,
  postReport as postHookReport,
  redact,
  runHook,
  trimmed,
} from "./hook-runtime.mjs";

export const SCHEMA = HOOK_SCHEMA;
export const HARNESS = "cursor";

// Cursor hook event -> Orrery run event. Session boundaries start and end the
// run; prompt, tool, and stop events are point-in-time observations
// (heartbeats), never leases. Subagent events are resolved separately below so
// they can be guarded on `subagent_id`.
const EVENT_MAP = {
  sessionStart: "run_started",
  sessionEnd: "run_ended",
  beforeSubmitPrompt: "run_heartbeat",
  preToolUse: "run_heartbeat",
  postToolUse: "run_heartbeat",
  postToolUseFailure: "run_heartbeat",
  stop: "run_heartbeat",
};

const SUBAGENT_EVENTS = new Set(["subagentStart", "subagentStop"]);

/** True when the payload describes a delegated subagent rather than the parent run. */
function isSubagentEvent(hook) {
  const name = trimmed(hook?.hook_event_name);
  return name !== null && SUBAGENT_EVENTS.has(name);
}

/**
 * Map a raw Cursor hook event name to a RunEventType, or null when the event is
 * ignored.
 *
 * Cursor documents `subagent_id` on `subagentStart` only, and Orrery treats a
 * `child_ended` with `agentId: null` as anonymous: it inserts a duplicate ended
 * row and leaves the started child row active forever. So child events are only
 * emitted when a non-empty `subagent_id` is present; otherwise the event
 * degrades to a heartbeat on the parent run.
 */
export function mapEvent(hook) {
  const name = trimmed(hook?.hook_event_name) ?? "";
  if (name === "subagentStart") {
    return trimmed(hook?.subagent_id) === null ? "run_heartbeat" : "child_started";
  }
  if (name === "subagentStop") {
    return trimmed(hook?.subagent_id) === null ? "run_heartbeat" : "child_ended";
  }
  return EVENT_MAP[name] ?? null;
}

/**
 * Build the exact REST body for one Cursor hook event. Returns null when there
 * is no run identity to correlate (the contract requires a runKey), so such
 * events are dropped rather than collapsed into a shared "unknown" run.
 *
 * Only an allowlist of fields is read: conversation/session ids, `model_id` /
 * `model`, `cursor_version`, and the subagent attribution fields. `prompt`,
 * `transcript_path`, `tool_input`, `tool_output`, `agent_transcript_path`,
 * `text`, and `summary` are deliberately never read: private conversation
 * content stays on the machine.
 *
 * Absent or blank metadata becomes null; the server stores null and the UI
 * shows `unknown`. Never synthesise a model from a display name or another run.
 */
export function buildReport(hook, options = {}) {
  if (hook === null || typeof hook !== "object" || Array.isArray(hook)) return null;
  const event = mapEvent(hook);
  if (event === null) return null;

  // A subagent reports against its parent conversation; `session_id` is not part
  // of the subagent payloads, so it is only consulted for parent-run events.
  const nativeSessionId = isSubagentEvent(hook)
    ? trimmed(hook.parent_conversation_id) ?? trimmed(hook.conversation_id)
    : trimmed(hook.parent_conversation_id) ?? trimmed(hook.conversation_id) ?? trimmed(hook.session_id);
  if (nativeSessionId === null) return null;

  const report = {
    schema: SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    model: trimmed(hook.model_id) ?? trimmed(hook.model),
    harnessVersion: trimmed(hook.cursor_version) ?? trimmed(options.harnessVersion),
    at: options.at ?? new Date().toISOString(),
  };

  if (event === "child_started" || event === "child_ended") {
    report.agentId = trimmed(hook.subagent_id);
    report.agentType = trimmed(hook.subagent_type);
    const childModel = trimmed(hook.subagent_model);
    if (childModel !== null) report.child = { model: childModel };
  }
  return report;
}

export { redact };

/** The `/api/runs/hook` endpoint for a base URL, preserving reverse-proxy subpaths. */
export function endpoint(base) {
  return hookEndpoint(base)?.href ?? null;
}

/**
 * POST one report. Return true only on a 2xx. Every failure is swallowed: a hook must never
 * block the conversation, and the key must never appear in an error we might emit.
 */
export function postReport(report, options = {}) {
  return postHookReport(report, { defaultTimeoutMs: 2000, ...options });
}

/** Entry point. Always resolves, always exits 0, and writes only the configured stdout mode. */
export function main() {
  return runHook({
    map: (input, { at, harnessVersion }) => buildReport(input, { at, harnessVersion }),
    // Cursor exports its own version to hook processes; the payload's
    // `cursor_version` wins when present.
    harnessVersion: trimmed(process.env.CURSOR_VERSION),
    defaultTimeoutMs: 2000,
  });
}

const invokedPath = trimmed(process.argv[1]);
if (invokedPath !== null && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await main();
}
