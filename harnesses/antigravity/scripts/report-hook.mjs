// Google Antigravity -> Orrery run reporting hook.
//
// Antigravity invokes a lifecycle hook with one camelCase JSON object on stdin
// (`conversationId`, `modelName`, `hookEventName`, `fullyIdle`, ...). This file
// is a thin, pure event mapper: stdin reading, credential resolution, transport,
// redaction, tracing, and stdout formatting all live in the synced shared
// runtime (`./hook-runtime.mjs`).
//
// Antigravity hooks are synchronous and must print a JSON object on stdout, so
// the stdout contract is chosen by an explicit `--stdout=<mode>` flag in
// `hooks.json` rather than by delivery success: `PreToolUse` always answers
// `{"decision":"allow"}` and every other event answers `{}`, even when stdin is
// empty, truncated, or malformed.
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
import { HOOK_SCHEMA, hookEndpoint, readStdin, runHook, trimmed } from "./hook-runtime.mjs";

export const HARNESS = "antigravity";
export { HOOK_SCHEMA, hookEndpoint };

// Antigravity hook event -> Orrery run event.
//
// `PreInvocation` maps to `run_started`, not `run_heartbeat`: Antigravity has no
// `SessionEnd` event, so a fully idle `Stop` ends the run, and Orrery never
// revives an explicitly ended run on a heartbeat. Turn 2 and later must
// therefore start the run again. `SessionStart` and `PreInvocation` together
// mirror Claude Code's `SessionStart` / `UserPromptSubmit` pair.
//
// `Stop` is resolved separately because it depends on `fullyIdle`: a stop with
// background tasks still running is only a point-in-time observation.
const EVENT_MAP = Object.freeze({
  SessionStart: "run_started",
  PreInvocation: "run_started",
  PostInvocation: "run_heartbeat",
  PreToolUse: "run_heartbeat",
  PostToolUse: "run_heartbeat",
});

/** Map one raw Antigravity hook payload to an Orrery run event, or null when ignored. */
export function mapEvent(input) {
  const name = typeof input?.hookEventName === "string" ? input.hookEventName : "";
  if (name === "Stop") return input.fullyIdle === true ? "run_ended" : "run_heartbeat";
  return Object.hasOwn(EVENT_MAP, name) ? EVENT_MAP[name] : null;
}

/**
 * Build the exact REST body for one Antigravity hook event.
 *
 * Only an allowlist of fields is read. `lastUserInput`, `transcriptPath`,
 * `artifactDirectoryPath`, `toolCall.args`, and `error` are deliberately never
 * read: private prompts, transcripts, and tool arguments stay on the machine.
 *
 * Returns null when the event is unknown or there is no run identity to
 * correlate, so such events are dropped rather than collapsed into a shared
 * "unknown" run. Absent metadata stays null instead of being invented, and
 * Antigravity reports no harness version at all.
 */
export function buildReport(input, options = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const event = mapEvent(input);
  if (event === null) return null;
  const nativeSessionId = trimmed(input.conversationId);
  if (nativeSessionId === null) return null;

  return {
    schema: HOOK_SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    runId: null,
    model: trimmed(input.modelName),
    harnessVersion: null,
    at: options.at ?? new Date().toISOString(),
  };
}

/**
 * Entry point. Always resolves, always exits 0, and writes only the configured
 * stdout mode, so an unreachable or misconfigured Orrery never blocks
 * Antigravity's synchronous hook loop.
 */
export function run(env = process.env, fetchImpl = fetch, stdin = readStdin) {
  return runHook({
    map: (input, { at }) => buildReport(input, { at }),
    env,
    fetchImpl,
    readStdinImpl: stdin,
    harnessVersion: null,
    defaultTimeoutMs: 2000,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
