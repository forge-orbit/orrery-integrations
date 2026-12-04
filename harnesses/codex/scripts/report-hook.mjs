#!/usr/bin/env node
// Codex CLI -> Orrery run reporting hook.
//
// Codex invokes command hooks with one JSON object on stdin. This file is a thin,
// pure event mapper: stdin reading, credential resolution, transport, redaction,
// tracing, and stdout formatting live in the synced shared runtime
// (`./hook-runtime.mjs`).
//
// It is deliberately non-blocking: a hook that fails to reach Orrery must never
// stop the harness, print to stdout, or leak the API key. All diagnostics are
// opt-in and redacted; the key is read at run time and is never part of the
// request body, a log line, or a committed file.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOOK_SCHEMA,
  hookEndpoint,
  postReport as postHookReport,
  readKey as readEnvKey,
  readStdin,
  redact,
  runHook,
} from "./hook-runtime.mjs";
import { trimmed } from "./credentials.mjs";

export const SCHEMA = HOOK_SCHEMA;
export const HARNESS = "codex";

// Codex hook event -> Orrery run event. SessionStart covers both `startup` and `resume`:
// a resume reuses the native session id, and the service reactivates an ended run. Tool and
// prompt events are point-in-time observations (heartbeats), never leases. Subagent hooks
// keep the parent session id and carry child attribution in agent_id / agent_type.
const EVENT_MAP = {
  SessionStart: "run_started",
  SessionEnd: "run_ended",
  SubagentStart: "child_started",
  SubagentStop: "child_ended",
  PreToolUse: "run_heartbeat",
  PostToolUse: "run_heartbeat",
  UserPromptSubmit: "run_heartbeat",
  PermissionRequest: "run_heartbeat",
  Stop: "run_heartbeat",
  PreCompact: "run_heartbeat",
  PostCompact: "run_heartbeat",
  Interrupt: "run_heartbeat",
  PreModelRequest: "run_heartbeat",
  PostModelRequest: "run_heartbeat",
};

/** Map a raw Codex hook event name to a RunEventType, or null when the event is ignored. */
export function mapEvent(hook) {
  const name = typeof hook?.hook_event_name === "string" ? hook.hook_event_name : "";
  return EVENT_MAP[name] ?? null;
}

function trimmedString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

// Absent or blank metadata becomes null; the server stores null and the UI shows `unknown`.
// Never synthesise a model from a display name or from another run.
function nullableField(value) {
  return trimmedString(value);
}

/**
 * Build the exact REST body for one Codex hook event. Returns null when there is no run
 * identity to correlate (the contract requires a runKey), so such events are dropped rather
 * than collapsed into a shared "unknown" run.
 */
export function buildReport(hook, options = {}) {
  const event = mapEvent(hook);
  if (event === null) return null;
  const nativeSessionId = trimmedString(hook?.session_id);
  if (nativeSessionId === null) return null;

  const report = {
    schema: SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    model: nullableField(hook?.model),
    harnessVersion: nullableField(options.harnessVersion),
    at: options.at ?? new Date().toISOString(),
  };

  if (event === "child_started" || event === "child_ended") {
    report.agentId = nullableField(hook?.agent_id);
    report.agentType = nullableField(hook?.agent_type);
  }
  return report;
}

export { redact };

/** The API key comes from the process environment, never from the payload. */
export function readKey() {
  return readEnvKey(process.env);
}

/** The `/api/runs/hook` endpoint for a base URL, preserving reverse-proxy subpaths. */
export function endpoint(base) {
  return hookEndpoint(base)?.href ?? null;
}

/**
 * POST one report. Return true only on a 2xx. Every failure is swallowed: a hook must never
 * block the conversation, and the key must never appear in an error we might emit.
 */
export function postReport(report, options = {}) {
  return postHookReport(report, { defaultTimeoutMs: 3000, ...options });
}

export { readStdin };

/** Entry point. Always resolves, always exits 0, and writes only the configured stdout mode. */
export function main() {
  return runHook({
    map: (input, { at, harnessVersion }) => buildReport(input, { at, harnessVersion }),
    harnessVersion: trimmed(process.env.ORRERY_CODEX_VERSION),
    defaultTimeoutMs: 3000,
  });
}

const invokedPath = trimmed(process.argv[1]);
if (invokedPath !== null && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await main();
}
