#!/usr/bin/env node
// Devin CLI and Devin Desktop (formerly Windsurf) -> Orrery run reporting hook.
//
// Devin invokes a plugin's command hooks with one JSON object on stdin
// (`hook_event_name`, `session_id`, `prompt_id`, plus event-specific fields).
// This file is a thin, pure event mapper: stdin reading, credential
// resolution, transport, redaction, tracing, and stdout formatting live in the
// synced shared runtime (`./hook-runtime.mjs`).
//
// Devin hooks are best effort and fail open, and this hook keeps that promise:
// it never blocks a tool call, never writes to stdout unless the hook config
// asks for it, never leaks a credential, and always exits 0.
//
// Devin sends no model or application version on its lifecycle payloads, so
// `model` and `harnessVersion` are always reported as null rather than being
// invented from another field.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_SCHEMA, hookEndpoint, runHook, trimmed } from "./hook-runtime.mjs";

export const HARNESS = "devin";
export const SCHEMA = HOOK_SCHEMA;

// Devin hook event -> Orrery run event. `SessionStart` covers both `startup`
// and `resume`: a resume reuses the native session id and the service
// reactivates the ended run. Prompt, tool, stop, and compaction events are
// point-in-time observations (heartbeats), never claim leases. Devin exposes
// no subagent lifecycle hooks, so no `child_*` events are emitted.
const EVENT_MAP = {
  SessionStart: "run_started",
  SessionEnd: "run_ended",
  UserPromptSubmit: "run_heartbeat",
  PreToolUse: "run_heartbeat",
  PostToolUse: "run_heartbeat",
  Stop: "run_heartbeat",
  PostCompaction: "run_heartbeat",
};

/** Map a raw Devin hook event name to a RunEventType, or null when the event is ignored. */
export function mapEvent(hook) {
  const name = typeof hook?.hook_event_name === "string" ? hook.hook_event_name : "";
  return Object.hasOwn(EVENT_MAP, name) ? EVENT_MAP[name] : null;
}

/**
 * Build the exact REST body for one Devin hook event. Returns null when there
 * is no run identity to correlate (the contract requires a runKey), so such
 * events are dropped rather than collapsed into a shared "unknown" run.
 *
 * Only `hook_event_name` and `session_id` are read. `prompt`, `tool_input`,
 * `tool_response`, `summary`, `stop_hook_active`, and `prompt_id` are never
 * read: prompts, tool arguments, tool output, and compaction summaries stay
 * on the machine.
 */
export function buildReport(hook, options = {}) {
  const event = mapEvent(hook);
  if (event === null) return null;
  const nativeSessionId = trimmed(hook?.session_id);
  if (nativeSessionId === null) return null;

  return {
    schema: SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    runId: null,
    model: null,
    harnessVersion: null,
    at: options.at ?? new Date().toISOString(),
  };
}

/** The `/api/runs/hook` endpoint for a base URL, preserving reverse-proxy subpaths. */
export function endpoint(base) {
  return hookEndpoint(base)?.href ?? null;
}

/** Entry point. Always resolves, always exits 0, and writes only the configured stdout mode. */
export function main() {
  return runHook({
    map: (input, { at }) => buildReport(input, { at }),
  });
}

const invokedPath = trimmed(process.argv[1]);
if (invokedPath !== null && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await main();
}
