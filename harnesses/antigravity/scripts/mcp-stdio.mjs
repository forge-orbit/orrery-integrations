// Canonical stdio MCP proxy for every Orrery Bridge Integration.
//
// Forwards JSON-RPC over stdin/stdout to Orrery's `/mcp` endpoint, adds the
// local `orrery_wait_for_input` inbox wait tool, and keeps the run's claim lease
// renewed while that tool waits. The transport and the inbox wait state machine
// live in the synced `./inbox-wait.mjs` module; credential resolution comes from
// the synced `./credentials.mjs` module, so the strict non-mixing Credential
// Source contract applies here exactly as it does to lifecycle hooks.
//
// Zero dependencies on Node 22+. Synced verbatim into every Bridge
// Integration's `scripts/` directory by `node scripts/sync-shared.mjs`.
import { createInterface } from "node:readline";
import { CredentialError, resolveCredentials } from "./credentials.mjs";
import {
  OrreryMcpError,
  WAIT_TOOL_SCHEMA,
  createMcpClient,
  toolResult,
  waitForInput,
} from "./inbox-wait.mjs";

class BridgeError extends OrreryMcpError {}

/** Resolve the single Credential Source, surfacing an actionable error when unset. */
async function credentials() {
  try {
    return await resolveCredentials();
  } catch (error) {
    if (error instanceof CredentialError) throw new BridgeError(error.message);
    throw new BridgeError("Could not resolve Orrery credentials.");
  }
}

const client = createMcpClient({ resolveCredentialsImpl: credentials });

const pending = new Map();
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");

async function dispatch(request, signal) {
  if (request.method === "tools/call" && request.params?.name === WAIT_TOOL_SCHEMA.name) {
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: await waitForInput(request.params.arguments, { callTool: client.callTool, signal }),
    };
  }

  const response = await client.forward(request, signal);
  if (request.method === "tools/list" && response?.result?.tools) {
    for (const tool of response.result.tools) {
      if (tool.name === "ask_for_input" && !String(tool.description ?? "").includes("orrery_wait_for_input")) {
        const note =
          "To continue this conversation when the human replies, keep calling orrery_wait_for_input with the returned question ID and your active session ID. " +
          "Honor stopRequested and use stop_session if asked to stop.";
        tool.description = tool.description ? `${tool.description} ${note}` : note;
      }
      if (tool.name === "report_progress" && !String(tool.description ?? "").includes("planSteps")) {
        const note =
          'Pass required issueId and summary, plus sessionId to fence delayed reports, and optional planSteps: { title: string; status: "done" | "now" | "next" }[] ' +
          "(max 50 steps, trimmed title 1..500 chars). Send the full current plan snapshot whenever steps change " +
          "(completed/done -> done, in_progress/now -> now, pending/next -> next); this sets plan_steps_source = 'mcp' " +
          "and fences ACP stream updates. Check stopRequested, stopRequestedAt, and stopReason on every response and stop promptly if requested.";
        tool.description = tool.description ? `${tool.description} ${note}` : note;
      }
    }
    if (!response.result.nextCursor) response.result.tools.push(WAIT_TOOL_SCHEMA);
  }
  return response;
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
    return;
  }
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
    write({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: -32600, message: "Invalid request" } });
    return;
  }
  if (request.method === "notifications/cancelled") {
    pending.get(request.params?.requestId)?.abort();
    return;
  }
  const controller = new AbortController();
  const hasId = Object.hasOwn(request, "id");
  if (hasId) pending.set(request.id, controller);
  try {
    const response = await dispatch(request, controller.signal);
    if (response && hasId) write(response);
  } catch (error) {
    if (hasId && !controller.signal.aborted) {
      const message = error instanceof OrreryMcpError
        ? error.message
        : "Could not reach Orrery MCP or read its response.";
      if (request.method === "tools/call") {
        write({ jsonrpc: "2.0", id: request.id, result: toolResult({ message }, true) });
      } else {
        write({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } });
      }
    }
  } finally {
    if (hasId) pending.delete(request.id);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
input.on("line", (line) => { if (line.trim()) void handle(line); });
input.on("close", () => { for (const controller of pending.values()) controller.abort(); });
