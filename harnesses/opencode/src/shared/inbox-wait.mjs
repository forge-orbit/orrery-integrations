// Canonical in-process inbox wait and Streamable HTTP `/mcp` caller.
//
// Every Integration inherits the same lease fence: an inbox wait may renew a
// claim only with the work-session ID supplied in the original request, so a
// delayed wait can never keep a replacement claim alive. The same module backs
// the Bridge Integrations' stdio proxy and the In-Process Integrations' native
// `orrery_wait_for_input` tools.
//
// Credential resolution comes from the synced `./credentials.mjs` module, so
// the strict non-mixing Credential Source contract (ADR 0001) applies here
// exactly as it does to lifecycle hooks.
//
// Zero dependencies on Node 22+. Synced verbatim into every Bridge
// Integration's `scripts/` directory and into every In-Process Integration's
// `src/shared/` directory by `node scripts/sync-shared.mjs`.
import { setTimeout as sleep } from "node:timers/promises";
import { resolveCredentials, withPath } from "./credentials.mjs";

export const WAIT_TOOL_SCHEMA = Object.freeze({
  name: "orrery_wait_for_input",
  description:
    "Wait up to 20 seconds for an Orrery inbox answer, renewing this run's active claim when needed. " +
    "Call again while status is open. An answered question contains the human's reply. " +
    "A paused question requires a human answer; fallback_used carries the authorized fallback.",
  inputSchema: {
    type: "object",
    properties: {
      issueId: { type: "string", minLength: 1 },
      questionId: { type: "string", minLength: 1 },
      runId: { type: "string", minLength: 1 },
      sessionId: { type: "string", minLength: 1 },
    },
    required: ["issueId", "questionId", "runId", "sessionId"],
  },
});

/** An actionable Orrery MCP failure that a caller may surface as a tool error. */
export class OrreryMcpError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "OrreryMcpError";
  }
}

/**
 * Parse one Streamable HTTP `/mcp` response. Orrery answers either JSON or a
 * stateless SSE stream whose `data:` event carries the JSON-RPC message.
 */
export function parseMcpResponse(body, contentType, id) {
  if (contentType?.startsWith("application/json")) {
    const message = JSON.parse(body);
    if (message.id === id) return message;
  }

  if (contentType?.startsWith("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id === id) return message;
    }
  }
  throw new OrreryMcpError("Orrery returned no matching MCP response.");
}

/** A JSON-RPC tool result that carries the same value in text and structured form. */
export function toolResult(value, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  };
}

function mergeSignals(signal, timeoutMs) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? AbortSignal.timeout(timeoutMs)
    : null;
  if (signal && timeout) return AbortSignal.any([signal, timeout]);
  return signal ?? timeout ?? undefined;
}

/**
 * Create a Streamable HTTP `/mcp` JSON-RPC client.
 *
 * @param {object} [options]
 * @param {() => Promise<{ url: string | URL, key: string }>} [options.resolveCredentialsImpl]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs] per-request timeout; non-positive disables it
 * @param {string} [options.protocolVersion] an initial `MCP-Protocol-Version`
 */
export function createMcpClient(options = {}) {
  const resolveCredentialsImpl = options.resolveCredentialsImpl ?? resolveCredentials;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  let protocolVersion = options.protocolVersion;
  let sequence = 0;

  async function forward(request, signal) {
    const { url, key } = await resolveCredentialsImpl();
    const headers = {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
    const response = await fetchImpl(withPath(url, "/mcp"), {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      redirect: "error",
      signal: mergeSignals(signal, timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OrreryMcpError(`Orrery MCP returned HTTP ${response.status}.`);
    }
    if (!Object.hasOwn(request, "id")) {
      await response.body?.cancel();
      return undefined;
    }
    const message = parseMcpResponse(
      await response.text(),
      response.headers.get("content-type"),
      request.id,
    );
    if (request.method === "initialize") protocolVersion = message.result?.protocolVersion;
    return message;
  }

  async function callTool(name, args, signal) {
    const response = await forward({
      jsonrpc: "2.0",
      id: `orrery-local-${++sequence}`,
      method: "tools/call",
      params: { name, arguments: args },
    }, signal);
    if (response.error || response.result?.isError) {
      const code = response.result?.structuredContent?.code;
      throw new OrreryMcpError(`Orrery could not ${name}${code ? ` (${code})` : ""}.`);
    }
    return response.result.structuredContent;
  }

  return { forward, callTool };
}

/**
 * Wait for an inbox answer while renewing the run's active claim when needed.
 *
 * Returns a JSON-RPC tool result. The caller supplies `callTool` (or the
 * client returned by `createMcpClient`), an optional `AbortSignal`, and an
 * optional progress callback for Pi `onUpdate` / OpenCode `context.progress`.
 *
 * @param {object} args
 * @param {object} [options]
 * @param {(name: string, args: object, signal?: AbortSignal) => Promise<object>} options.callTool
 * @param {AbortSignal} [options.signal]
 * @param {(progress: { status: string, elapsedMs: number, remainingMs: number }) => void} [options.onProgress]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleepImpl]
 * @param {() => number} [options.nowImpl]
 * @param {() => number} [options.perfNowImpl]
 * @param {number} [options.maxWaitMs]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.renewThresholdMs]
 */
export async function waitForInput(args, options = {}) {
  const { issueId, questionId, runId, sessionId } = args ?? {};
  if (![issueId, questionId, runId, sessionId].every((id) => typeof id === "string" && id.trim())) {
    throw new OrreryMcpError("Provide issueId, questionId, runId and sessionId.");
  }

  const {
    callTool,
    signal,
    onProgress,
    sleepImpl = (ms, abortSignal) => sleep(ms, undefined, { signal: abortSignal }),
    nowImpl = Date.now,
    perfNowImpl = () => performance.now(),
    maxWaitMs = 20_000,
    pollIntervalMs = 3_000,
    renewThresholdMs = 120_000,
  } = options;
  if (typeof callTool !== "function") {
    throw new OrreryMcpError("Provide a callTool function to wait for Orrery input.");
  }

  const startedAt = perfNowImpl();
  const reportProgress = (question) => {
    if (typeof onProgress !== "function") return;
    try {
      const elapsedMs = Math.max(0, perfNowImpl() - startedAt);
      onProgress({
        status: question.status,
        elapsedMs,
        remainingMs: Math.max(0, maxWaitMs - elapsedMs),
      });
    } catch {
      // A harness progress callback must never break the wait.
    }
  };

  const readQuestion = async () => {
    const { questions } = await callTool("list_issue_questions", { issueId }, signal);
    const question = questions.find((row) => row.id === questionId && row.runId === runId);
    if (!question) throw new OrreryMcpError("This run has no such question on the issue.");
    reportProgress(question);
    return question;
  };

  let question = await readQuestion();
  if (question.status !== "open") return toolResult({ question });

  const stopResult = (session) => toolResult({
    question,
    stopRequested: true,
    ...(session?.stopRequestedAt !== undefined ? { stopRequestedAt: session.stopRequestedAt } : {}),
    ...(session?.stopReason !== undefined ? { stopReason: session.stopReason } : {}),
  });

  const { resume } = await callTool("resume_work_session", { issueId, runId }, signal);
  if (resume.disposition !== "active" || resume.session?.id !== sessionId) {
    throw new OrreryMcpError("This run no longer holds the specified active claim.");
  }
  if (resume.session.stopRequested) return stopResult(resume.session);

  const leaseExpiresAt = Date.parse(resume.session.leaseExpiresAt);
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt - nowImpl() < renewThresholdMs) {
    // The original work-session ID fences a delayed renewal against a replacement claim.
    const { session } = await callTool("renew_claim", { issueId, sessionId }, signal);
    if (session.stopRequested) return stopResult(session);
  }

  while (question.status === "open") {
    const remaining = maxWaitMs - (perfNowImpl() - startedAt);
    if (remaining <= 0) break;
    await sleepImpl(Math.max(0, Math.min(remaining, pollIntervalMs)), signal);
    question = await readQuestion();
  }
  return toolResult({ question });
}
