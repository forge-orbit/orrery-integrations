// Claude Code hook that reports run lifecycle events to Orrery.
//
// Claude Code invokes this with one JSON object on stdin (hook_event_name,
// session_id, tool_name, ...). This file is a thin, pure event mapper: all
// stdin reading, credential resolution, transport, redaction, and stdout
// formatting live in the synced shared runtime (`./hook-runtime.mjs`).
//
// Nothing is written to stdout unless the hook config asks for it: a hook must
// not change Claude Code's behaviour, and a failed report must never block a
// tool call.
//
// Configuration (environment, never committed):
//   ORRERY_URL              base URL, e.g. http://127.0.0.1:8080
//   ORRERY_API_KEY          the agent's API key secret (fallback: ORRERY_AGENT_KEY)
//   ORRERY_API_KEY_FILE     path to a file containing it (fallback: ORRERY_AGENT_KEY_FILE)
//   ORRERY_CONFIG_FILE      local Orrery config file, used only when no ORRERY_* credential var is set
//   ORRERY_HOOK_TIMEOUT_MS  fetch timeout in ms (default 2000)
//   ORRERY_HOOK_DEBUG       any non-off value writes a redacted event line to stderr
//   ORRERY_HOOK_TRACE       path to a redacted JSONL trace file
import { pathToFileURL } from "node:url";
import {
  HOOK_SCHEMA,
  hookEndpoint,
  readStdin,
  runHook,
} from "./hook-runtime.mjs";

export const HARNESS = "claude-code";
export { HOOK_SCHEMA };
export { hookEndpoint };

function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

// Map one Claude Code hook payload onto the shared run-reporting contract. Only an
// allowlist of fields is copied. `transcript_path`, `tool_input`, `tool_response`,
// `prompt` and `last_assistant_message` are deliberately never read: private transcripts
// stay on the machine.
export function mapHookEvent(input, at = new Date().toISOString()) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const nativeSessionId = text(input.session_id);
  if (nativeSessionId === null) return null; // no correlation key: report nothing

  const agentId = text(input.agent_id);
  const agentType = text(input.agent_type);
  const name = text(input.hook_event_name) ?? "";

  let event;
  if (name === "SessionStart" || name === "UserPromptSubmit") {
    event = "run_started";
  } else if (name === "SessionEnd" || name === "Stop" || name === "SubagentStop") {
    // A Stop with child attribution ends the child; otherwise it ends the run.
    event = agentId !== null && name !== "SessionEnd" ? "child_ended" : "run_ended";
  } else if (agentId !== null) {
    event = "child_started";
  } else {
    // PreToolUse / PostToolUse are point-in-time observations, not a claim lease.
    event = "run_heartbeat";
  }

  return {
    schema: HOOK_SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    runId: null,
    model: text(input.model),
    harnessVersion: text(input.harness_version ?? input.version),
    agentId,
    agentType,
    at,
  };
}

// The whole hook is best-effort. Any failure is swallowed and the hook exits 0, so an
// unreachable or misconfigured Orrery never blocks Claude Code. Debug output is redacted
// and never contains the body, key, or transcript path.
export function run(env = process.env, fetchImpl = fetch, stdin = readStdin) {
  return runHook({
    map: (input, { at }) => mapHookEvent(input, at),
    env,
    fetchImpl,
    readStdinImpl: stdin,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
