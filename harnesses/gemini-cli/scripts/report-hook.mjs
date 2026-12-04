#!/usr/bin/env node
// Gemini CLI -> Orrery run reporting hook.
//
// Gemini CLI invokes command hooks with one JSON object on stdin and parses
// stdout as JSON on exit 0, so this hook must print `{}` and nothing else. This
// file is a thin, pure event mapper: stdin reading, credential resolution,
// transport, redaction, tracing, and stdout formatting live in the synced
// shared runtime (`./hook-runtime.mjs`).
//
// It is deliberately non-blocking: a hook that fails to reach Orrery must never
// stop the harness, never print stray text to stdout, and never leak the API
// key. All diagnostics are opt-in and redacted; the key is read at run time and
// is never part of the request body, a log line, or a committed file.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOOK_SCHEMA,
  hookEndpoint,
  runHook,
  trimmed,
} from "./hook-runtime.mjs";

export const SCHEMA = HOOK_SCHEMA;
export const HARNESS = "gemini-cli";

// Gemini CLI hook event -> Orrery run event. `SessionStart` covers `startup`,
// `resume`, and `clear`; a resume reuses the native session id, and the service
// reactivates an ended run. Agent, tool, model, and compression events are
// point-in-time observations (heartbeats), never leases. Gemini CLI has no
// subagent hooks, so no child events are emitted.
//
// `AfterModel` is deliberately absent: it fires once per streaming chunk, which
// would flood Orrery with heartbeats. `BeforeModel` fires once per request and
// is the only event that carries the model name.
const EVENT_MAP = {
  SessionStart: "run_started",
  SessionEnd: "run_ended",
  BeforeAgent: "run_heartbeat",
  BeforeTool: "run_heartbeat",
  AfterTool: "run_heartbeat",
  AfterAgent: "run_heartbeat",
  PreCompress: "run_heartbeat",
  BeforeModel: "run_heartbeat",
};

/** The raw Gemini CLI event name, or an empty string when absent. */
function eventName(hook) {
  return typeof hook?.hook_event_name === "string" ? hook.hook_event_name : "";
}

/** Map a raw Gemini CLI hook event name to a RunEventType, or null when ignored. */
export function mapEvent(hook) {
  return EVENT_MAP[eventName(hook)] ?? null;
}

/**
 * Build the exact REST body for one Gemini CLI hook event. Returns null when
 * there is no run identity to correlate (the contract requires a runKey), so
 * such events are dropped rather than collapsed into a shared "unknown" run.
 *
 * Only an allowlist of fields is read. `transcript_path`, `prompt`,
 * `prompt_response`, `tool_input`, `tool_response`, and `llm_request.messages`
 * are never touched: private conversation content stays on the machine.
 *
 * Absent or blank metadata becomes null; the server stores null and the UI
 * shows `unknown`. Gemini CLI exposes no version field on hook payloads, so
 * `harnessVersion` is always null rather than invented.
 */
export function buildReport(hook, options = {}) {
  const name = eventName(hook);
  const event = EVENT_MAP[name] ?? null;
  if (event === null) return null;
  const nativeSessionId = trimmed(hook?.session_id);
  if (nativeSessionId === null) return null;

  // `llm_request.model` is the only model attribution Gemini CLI offers, and
  // only `BeforeModel` carries it. Never synthesise a model from another event.
  const model = name === "BeforeModel" ? trimmed(hook?.llm_request?.model) : null;

  return {
    schema: SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    model,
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
    harnessVersion: null,
    defaultTimeoutMs: 2000,
  });
}

const invokedPath = trimmed(process.argv[1]);
if (invokedPath !== null && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await main();
}
