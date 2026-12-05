// Pi In-Process Integration for Orrery.
//
// Pi loads extensions directly inside its own Node.js process, so this package
// needs no stdio proxy and no build step. It subscribes to Pi's lifecycle
// events, registers Orrery's remote Streamable HTTP `/mcp` endpoint with
// `exposure: "direct"`, and exposes `orrery_wait_for_input` as a native tool.
//
// Two Pi constraints shape the implementation:
//
// 1. `ExtensionRunner.emit()` awaits every handler sequentially. Every hook
//    handler except `session_shutdown` therefore starts delivery and returns
//    immediately, so telemetry can never delay a turn or a tool call. A
//    `session_shutdown` handler waits briefly for `run_ended`, with a hard
//    upper bound so quitting is never held hostage by a stalled server.
// 2. Only allowlisted metadata leaves the machine. Prompts, messages,
//    transcripts, tool arguments, and tool results are never read, logged, or
//    transmitted.
//
// Credential resolution comes from the synced `./shared/credentials.mjs`
// module, so the strict non-mixing Credential Source contract (ADR 0001)
// applies here exactly as it does to every Bridge Integration.
import {
  CredentialError,
  resolveCredentials,
  trimmed,
  withPath,
} from "./shared/credentials.mjs";
import {
  OrreryMcpError,
  WAIT_TOOL_SCHEMA,
  createMcpClient,
  waitForInput,
} from "./shared/inbox-wait.mjs";
import { HOOK_SCHEMA, deliverReport, redact } from "./shared/hook-runtime.mjs";

export const HARNESS = "pi";
export const SCHEMA = HOOK_SCHEMA;
export const SHUTDOWN_TIMEOUT_MS = 1500;
export const MCP_SERVER_NAME = "orrery";
export const MCP_TIMEOUT_SECONDS = 60;

const HOST_PACKAGE = "@earendil-works/pi-coding-agent";
const RESTART_REASONS = new Set(["new", "resume", "fork", "reload"]);

/** Pi lifecycle event -> `orrery.run.hook.v1` event. */
const EVENT_MAP = Object.freeze({
  session_start: "run_started",
  before_agent_start: "run_started",
  agent_start: "run_started",
  turn_start: "run_heartbeat",
  tool_execution_start: "run_heartbeat",
  tool_execution_end: "run_heartbeat",
  agent_settled: "run_heartbeat",
  session_shutdown: "run_ended",
});

/** Every Pi lifecycle event this Integration subscribes to. */
export const PI_EVENTS = Object.freeze(Object.keys(EVENT_MAP));

/** Map one Pi lifecycle event name to an Orrery run event, or null. */
export function mapEvent(eventName) {
  return EVENT_MAP[trimmed(eventName) ?? ""] ?? null;
}

/**
 * Format Pi's `ctx.model` as `provider/id`. A missing provider leaves just the
 * model id; a missing id is unknown (`null`) rather than an invented value.
 */
export function formatModel(model) {
  const provider = trimmed(model?.provider);
  const id = trimmed(model?.id);
  if (provider !== null && id !== null) return `${provider}/${id}`;
  return id;
}

/** Pi's native session ID, trimmed, or null when it is missing or unreadable. */
export function nativeSessionId(ctx) {
  try {
    return trimmed(ctx?.sessionManager?.getSessionId?.());
  } catch {
    return null;
  }
}

/**
 * Build the exact `orrery.run.hook.v1` body from allowlisted fields.
 *
 * Returns null when there is no run identity or event to report, so such
 * events are dropped rather than collapsed into a shared "unknown" run.
 */
export function buildPiReport(input = {}) {
  const event = trimmed(input?.event);
  const nativeSessionId = trimmed(input?.nativeSessionId);
  if (event === null || nativeSessionId === null) return null;
  return {
    schema: SCHEMA,
    event,
    runKey: { harness: HARNESS, nativeSessionId },
    model: trimmed(input?.model),
    harnessVersion: trimmed(input?.harnessVersion),
    at: trimmed(input?.at) ?? new Date().toISOString(),
  };
}

function positiveTimeout(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Create one Pi extension instance.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env] credential and delivery environment
 * @param {string} [options.platform] platform for Credential Source paths
 * @param {string | null} [options.harnessVersion] injected Pi version; omit to import `VERSION`
 * @param {() => Promise<string | null | undefined>} [options.resolveHarnessVersionImpl] version resolver override
 * @param {number} [options.hookTimeoutMs] per-report HTTP timeout, default 2000
 * @param {number} [options.shutdownTimeoutMs] bounded `run_ended` flush, default 1500
 * @param {(overrides?: object) => Promise<{ url: string | URL, key: string }>} [options.resolveCredentialsImpl]
 * @param {(report: object, options: object) => Promise<boolean> | boolean} [options.deliverReportImpl]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {object} [options.waitOptions] extra options forwarded to the shared wait
 */
export function createOrreryExtension(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const deliverReportImpl = options.deliverReportImpl ?? deliverReport;
  const hookTimeoutMs = positiveTimeout(options.hookTimeoutMs, 2000);
  const shutdownTimeoutMs = positiveTimeout(options.shutdownTimeoutMs, SHUTDOWN_TIMEOUT_MS);
  const mcpTimeoutMs = positiveTimeout(options.mcpTimeoutMs, 8000);
  const waitOptions = options.waitOptions ?? {};

  const resolver = options.resolveCredentialsImpl ?? ((overrides = {}) => resolveCredentials({
    env: overrides.env ?? env,
    platform: overrides.platform ?? platform,
  }));

  const state = {
    activeSessionId: null,
    started: false,
    model: null,
    harnessVersion: Object.hasOwn(options, "harnessVersion")
      ? trimmed(options.harnessVersion)
      : null,
    mcp: { status: "pending", warning: null },
    waitTool: "pending",
  };

  // Resolve Pi's exported VERSION lazily, and never fail extension load when
  // the host package is unavailable (for example under root `npm test`).
  const versionReady = Object.hasOwn(options, "harnessVersion")
    ? Promise.resolve(state.harnessVersion)
    : Promise.resolve()
      .then(() => (
        options.resolveHarnessVersionImpl
          ? options.resolveHarnessVersionImpl()
          : import(HOST_PACKAGE).then((module) => module?.VERSION)
      ))
      .then((version) => {
        state.harnessVersion = trimmed(version);
        return state.harnessVersion;
      })
      .catch(() => null);

  function rememberModel(ctx) {
    if (state.model === null) state.model = formatModel(ctx?.model);
  }

  function reportFor(event, id) {
    return buildPiReport({
      event,
      nativeSessionId: id,
      model: state.model,
      harnessVersion: state.harnessVersion,
    });
  }

  /** Delivery options shared by fire-and-forget sends and shutdown flushes. */
  function deliveryOptions(timeoutMs) {
    return {
      env,
      platform,
      resolveCredentialsImpl: resolver,
      fetchImpl: options.fetchImpl,
      timeoutMs,
    };
  }

  /** Start one report without waiting for it to settle. */
  function send(report, timeoutMs = hookTimeoutMs) {
    if (report === null) return;
    try {
      void Promise.resolve(deliverReportImpl(report, deliveryOptions(timeoutMs)))
        .catch(() => false);
    } catch {
      // Telemetry is best-effort and must never surface into a Pi turn.
    }
  }

  /** Await one report for at most `timeoutMs`, even if the sender stalls. */
  async function flush(report, timeoutMs) {
    if (report === null) return false;
    let timer;
    const bound = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        Promise.resolve(deliverReportImpl(report, deliveryOptions(timeoutMs)))
          .catch(() => false),
        bound,
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function startRun(id, ctx) {
    rememberModel(ctx);
    if (state.activeSessionId === id && state.started) return;
    state.activeSessionId = id;
    state.started = true;
    send(reportFor("run_started", id));
  }

  function maybeNotify(ctx) {
    if (state.mcp.warning === null || ctx?.hasUI !== true) return;
    const notify = ctx?.ui?.notify;
    if (typeof notify !== "function") return;
    const warning = state.mcp.warning;
    state.mcp.warning = null;
    try {
      notify.call(ctx.ui, warning, "warning");
    } catch {
      // A UI notification is best-effort too.
    }
  }

  function onSessionStart(event, ctx) {
    state.model = formatModel(ctx?.model);
    maybeNotify(ctx);
    const id = nativeSessionId(ctx);
    if (id === null) return;
    const reason = trimmed(event?.reason);
    if (
      state.activeSessionId !== id
      || (reason !== null && RESTART_REASONS.has(reason))
      || !state.started
    ) {
      state.activeSessionId = id;
      state.started = false;
    }
    startRun(id, ctx);
  }

  function onRunStart(_event, ctx) {
    const id = nativeSessionId(ctx);
    if (id === null) return;
    startRun(id, ctx);
  }

  function onHeartbeat(_event, ctx) {
    rememberModel(ctx);
    const id = nativeSessionId(ctx);
    if (id === null) return;
    send(reportFor("run_heartbeat", id));
  }

  function onModelSelect(event, ctx) {
    const next = formatModel(event?.model) ?? formatModel(ctx?.model);
    if (next !== null) state.model = next;
  }

  async function onSessionShutdown(_event, ctx) {
    rememberModel(ctx);
    const id = nativeSessionId(ctx);
    const ended = id !== null && state.activeSessionId === id && state.started
      ? reportFor("run_ended", id)
      : null;
    state.activeSessionId = null;
    state.started = false;
    state.model = null;
    if (ended !== null) await flush(ended, shutdownTimeoutMs);
  }

  async function registerMcpServer(pi) {
    if (typeof pi.registerMcpServer !== "function") {
      state.mcp = {
        status: "unsupported",
        warning:
          "Orrery could not register its MCP server because Pi's built-in MCP support is unavailable. "
          + "Remove --no-mcp, or add the Orrery server to ~/.pi/agent/mcp.json.",
      };
      return;
    }
    try {
      const resolved = await resolver();
      const key = trimmed(resolved?.key);
      if (key === null) throw new CredentialError("unconfigured", "Orrery is not configured.");
      const url = withPath(resolved.url, "/mcp").href;
      await pi.registerMcpServer(MCP_SERVER_NAME, {
        url,
        headers: { Authorization: `Bearer ${key}` },
        exposure: "direct",
        timeout: MCP_TIMEOUT_SECONDS,
      });
      state.mcp = { status: "registered", warning: null };
    } catch (error) {
      if (error instanceof CredentialError) {
        // Missing credentials are a silent no-op until a tool actually needs
        // Orrery; the wait tool then returns an actionable error.
        state.mcp = { status: "unconfigured", warning: null };
        return;
      }
      state.mcp = {
        status: "failed",
        warning:
          "Orrery could not register its MCP server for this session. "
          + "Add the Orrery server to ~/.pi/agent/mcp.json and reload Pi.",
      };
    }
  }

  const client = createMcpClient({
    resolveCredentialsImpl: resolver,
    fetchImpl: options.fetchImpl,
    timeoutMs: mcpTimeoutMs,
  });

  function waitToolError(error, signal) {
    if (error?.name === "AbortError" || signal?.aborted === true) return error;
    if (error instanceof CredentialError || error instanceof OrreryMcpError) {
      return new Error(redact(error.message));
    }
    return new Error("Could not reach Orrery MCP or read its response.");
  }

  function registerWaitTool(pi) {
    if (typeof pi.registerTool !== "function") {
      state.waitTool = "unsupported";
      return;
    }
    pi.registerTool({
      name: WAIT_TOOL_SCHEMA.name,
      label: "Orrery Wait for Input",
      description: WAIT_TOOL_SCHEMA.description,
      parameters: WAIT_TOOL_SCHEMA.inputSchema,
      exposure: "direct",
      async execute(_toolCallId, params, signal, onUpdate) {
        try {
          const result = await waitForInput(params, {
            ...waitOptions,
            callTool: client.callTool,
            signal,
            onProgress: (progress) => {
              if (typeof onUpdate !== "function") return;
              try {
                const remainingSeconds = Math.max(0, Math.ceil(progress.remainingMs / 1000));
                onUpdate({
                  content: [{
                    type: "text",
                    text: `Orrery inbox ${progress.status}; ${remainingSeconds}s remaining.`,
                  }],
                  details: { ...progress },
                });
              } catch {
                // A harness progress sink must never break the wait.
              }
            },
          });
          return { content: result.content, details: result.structuredContent };
        } catch (error) {
          throw waitToolError(error, signal);
        }
      },
    });
    state.waitTool = "registered";
  }

  function setup(pi) {
    if (pi === null || typeof pi !== "object") return Promise.resolve();
    if (typeof pi.on === "function") {
      const handlers = {
        run_started: onRunStart,
        run_heartbeat: onHeartbeat,
        run_ended: onSessionShutdown,
      };
      for (const [eventName, event] of Object.entries(EVENT_MAP)) {
        pi.on(eventName, eventName === "session_start" ? onSessionStart : handlers[event]);
      }
      pi.on("model_select", onModelSelect);
    }
    registerWaitTool(pi);
    const ready = registerMcpServer(pi);
    // Pi awaits an async factory before `session_start`, so both the host
    // VERSION import and MCP registration settle before the first report.
    return Promise.all([ready, versionReady]).then(() => undefined);
  }

  // The factory result is callable like Pi's own extension factories, and also
  // exposes `setup` and `state` for tests and embedders.
  function extension(pi) {
    return setup(pi);
  }
  extension.setup = setup;
  extension.state = state;
  return extension;
}

/**
 * Pi entry point. Returning the setup promise lets Pi await MCP registration
 * before the first session starts; setup never rejects, so a disabled or
 * replaced MCP runtime cannot crash extension load.
 */
export default function orreryExtension(pi) {
  return createOrreryExtension().setup(pi);
}
