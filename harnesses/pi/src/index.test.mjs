// Seam: the Pi In-Process Integration.
//
// These tests drive the real extension entry point with a mock Pi
// `ExtensionAPI` and loopback Orrery servers. Every extension receives an
// explicit `env` object, so a developer's ambient `ORRERY_*` exports or
// `~/.config/orrery/config.json` can never satisfy a test by accident.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  HARNESS,
  SCHEMA,
  buildPiReport,
  createOrreryExtension,
  formatModel,
  mapEvent,
  nativeSessionId,
} from "./index.mjs";
import { CredentialError } from "./shared/credentials.mjs";
import { WAIT_TOOL_SCHEMA } from "./shared/inbox-wait.mjs";

const unconfigured = async () => {
  throw new CredentialError(
    "unconfigured",
    "Orrery is not configured. Set ORRERY_URL and ORRERY_API_KEY (or ORRERY_API_KEY_FILE).",
  );
};

/** A minimal Pi ExtensionAPI that records handlers, tools, and MCP servers. */
function createMockPi({ registerMcpServer } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const servers = [];
  const api = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
  };
  if (registerMcpServer !== "absent") {
    api.registerMcpServer = registerMcpServer ?? ((name, config) => {
      servers.push({ name, config });
    });
  }
  return {
    api,
    handlers,
    tools,
    servers,
    async emit(event, payload = {}, ctx) {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
}

function ctxFor({
  id = "session-1",
  model = { provider: "openai", id: "gpt-5" },
  hasUI = false,
  ui,
} = {}) {
  const ctx = {
    hasUI,
    sessionManager: { getSessionId: () => id },
    model,
  };
  if (ui !== undefined) ctx.ui = ui;
  return ctx;
}

/** A loopback Orrery `/mcp` stand-in with recorded requests and assertions. */
async function startOrrery(t, handler) {
  const requests = [];
  const failures = [];
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const rpc = JSON.parse(body);
      requests.push({ url: request.url, headers: request.headers, rpc });
      const result = handler(rpc);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    } catch (error) {
      failures.push(error);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: error.message },
      }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests, failures };
}

/** A config.json plus a separate key file, referenced by ORRERY_CONFIG_FILE. */
async function configFixture(t, baseUrl, key = "disk-key") {
  const directory = await mkdtemp(join(tmpdir(), "orrery-pi-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "agent.key");
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    version: 1,
    url: baseUrl,
    apiKeyFile: "agent.key",
  }));
  return { configFile, key };
}

/** Poll until `predicate` is true, failing the test after `timeoutMs`. */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail("timed out waiting for the expected loopback request");
}

test("formatModel keeps provider/id, falls back to the model id, and never invents a model", () => {
  assert.equal(formatModel({ provider: "anthropic", id: "claude-sonnet" }), "anthropic/claude-sonnet");
  assert.equal(formatModel({ provider: " anthropic ", id: " claude-sonnet " }), "anthropic/claude-sonnet");
  assert.equal(formatModel({ id: "local-model" }), "local-model");
  assert.equal(formatModel({ provider: "anthropic" }), null);
  assert.equal(formatModel({ provider: "  ", id: "  " }), null);
  assert.equal(formatModel(null), null);
  assert.equal(formatModel(undefined), null);
});

test("mapEvent and buildPiReport expose only the orrery.run.hook.v1 fields", () => {
  assert.equal(HARNESS, "pi");
  assert.equal(SCHEMA, "orrery.run.hook.v1");
  assert.equal(mapEvent("session_start"), "run_started");
  assert.equal(mapEvent("before_agent_start"), "run_started");
  assert.equal(mapEvent("agent_start"), "run_started");
  assert.equal(mapEvent("turn_start"), "run_heartbeat");
  assert.equal(mapEvent("tool_execution_start"), "run_heartbeat");
  assert.equal(mapEvent("tool_execution_end"), "run_heartbeat");
  assert.equal(mapEvent("agent_settled"), "run_heartbeat");
  assert.equal(mapEvent("session_shutdown"), "run_ended");
  assert.equal(mapEvent("tool_call"), null);
  assert.equal(mapEvent(""), null);
  assert.equal(mapEvent(null), null);

  assert.deepEqual(buildPiReport({
    event: "run_started",
    nativeSessionId: "native-session",
    model: "anthropic/claude",
    harnessVersion: "1.8.0",
    at: "2026-12-05T12:00:00.000Z",
  }), {
    schema: "orrery.run.hook.v1",
    event: "run_started",
    runKey: { harness: "pi", nativeSessionId: "native-session" },
    model: "anthropic/claude",
    harnessVersion: "1.8.0",
    at: "2026-12-05T12:00:00.000Z",
  });
  assert.equal(buildPiReport({ event: "run_started" }), null);
  assert.equal(buildPiReport({ nativeSessionId: "native-session" }), null);

  assert.equal(nativeSessionId({ sessionManager: { getSessionId: () => "  native  " } }), "native");
  assert.equal(nativeSessionId({ sessionManager: { getSessionId: () => "" } }), null);
  assert.equal(nativeSessionId({ sessionManager: { getSessionId() { throw new Error("gone"); } } }), null);
  assert.equal(nativeSessionId(null), null);
});

test("lifecycle hooks deduplicate starts, restart after shutdown or /new, and carry allowlisted metadata", async () => {
  const reports = [];
  const extension = createOrreryExtension({
    env: {},
    platform: "linux",
    harnessVersion: "1.8.0",
    resolveCredentialsImpl: unconfigured,
    deliverReportImpl: async (report) => {
      reports.push(report);
      return true;
    },
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  const ctx = ctxFor();

  await pi.emit("session_start", { reason: "startup", prompt: "SECRET_PROMPT" }, ctx);
  await pi.emit("before_agent_start", { prompt: "SECRET_PROMPT", systemPrompt: "SECRET_SYSTEM" }, ctx);
  await pi.emit("agent_start", {}, ctx);
  assert.deepEqual(reports.map(({ event }) => event), ["run_started"]);

  await pi.emit("turn_start", {}, ctx);
  await pi.emit("tool_execution_start", { toolName: "bash", args: { command: "SECRET_ARG" } }, ctx);
  await pi.emit("tool_execution_end", { result: "SECRET_RESULT" }, ctx);
  await pi.emit("agent_settled", {}, ctx);
  assert.deepEqual(reports.map(({ event }) => event), [
    "run_started",
    "run_heartbeat",
    "run_heartbeat",
    "run_heartbeat",
    "run_heartbeat",
  ]);

  // `model_select` is authoritative even when a later event's context still
  // carries the pre-selection model snapshot.
  await pi.emit("model_select", {
    model: { provider: "anthropic", id: "claude-sonnet" },
    previousModel: { provider: "openai", id: "gpt-5" },
  }, ctx);
  assert.equal(reports.length, 5, "model_select itself is not a lifecycle report");
  await pi.emit("turn_start", {}, ctx);
  assert.equal(reports.at(-1).model, "anthropic/claude-sonnet");

  await pi.emit("session_shutdown", { reason: "new" }, ctx);
  assert.equal(reports.at(-1).event, "run_ended");
  assert.equal(reports.at(-1).model, "anthropic/claude-sonnet");

  // A completed shutdown must clear the active run so the next turn revives it.
  await pi.emit("before_agent_start", {}, ctx);
  assert.equal(reports.at(-1).event, "run_started");
  const restarted = reports.length;

  // `/new` restarts even when Pi reports the same native session ID.
  await pi.emit("session_start", { reason: "new" }, ctx);
  assert.equal(reports.length, restarted + 1);
  assert.equal(reports.at(-1).event, "run_started");

  // Missing or unreadable session identities are dropped, never invented.
  const beforeMissing = reports.length;
  await pi.emit("turn_start", {}, ctxFor({ id: "   " }));
  await pi.emit("session_start", { reason: "startup" }, {
    sessionManager: { getSessionId() { throw new Error("no session"); } },
    model: null,
  });
  assert.equal(reports.length, beforeMissing);

  const allowedKeys = ["schema", "event", "runKey", "model", "harnessVersion", "at"];
  for (const report of reports) {
    assert.deepEqual(Object.keys(report), allowedKeys);
    assert.deepEqual(Object.keys(report.runKey), ["harness", "nativeSessionId"]);
    assert.equal(report.schema, "orrery.run.hook.v1");
    assert.equal(report.runKey.harness, "pi");
    assert.equal(report.runKey.nativeSessionId, "session-1");
    assert.equal(report.harnessVersion, "1.8.0");
  }
  assert.ok(!JSON.stringify(reports).includes("SECRET_"),
    "prompts, system prompts, tool arguments, and tool results must never be transmitted");
});

test("setup awaits an asynchronous harnessVersion resolution before the first report", async () => {
  let releaseVersion;
  const versionGate = new Promise((resolve) => {
    releaseVersion = resolve;
  });
  const reports = [];
  const extension = createOrreryExtension({
    env: {},
    platform: "linux",
    resolveHarnessVersionImpl: async () => {
      await versionGate;
      return "1.9.0";
    },
    resolveCredentialsImpl: unconfigured,
    deliverReportImpl: async (report) => {
      reports.push(report);
      return true;
    },
  });
  const pi = createMockPi();
  let setupSettled = false;
  const setup = extension.setup(pi.api).then(() => {
    setupSettled = true;
  });

  try {
    await sleep(20);
    assert.equal(setupSettled, false, "setup must await VERSION resolution");
    releaseVersion();
    await setup;
    assert.equal(setupSettled, true);
    assert.equal(extension.state.harnessVersion, "1.9.0");

    await pi.emit("session_start", { reason: "startup" }, ctxFor());
    assert.equal(reports[0].harnessVersion, "1.9.0");
  } finally {
    releaseVersion();
  }
});

test("a new session without a model clears the previous session's model", async () => {
  const reports = [];
  const extension = createOrreryExtension({
    env: {},
    platform: "linux",
    harnessVersion: "1.8.0",
    resolveCredentialsImpl: unconfigured,
    deliverReportImpl: async (report) => {
      reports.push(report);
      return true;
    },
  });
  const pi = createMockPi();
  await extension.setup(pi.api);

  await pi.emit("session_start", { reason: "startup" }, ctxFor({
    model: { provider: "anthropic", id: "claude-sonnet" },
  }));
  assert.equal(reports.at(-1).model, "anthropic/claude-sonnet");

  await pi.emit("session_shutdown", { reason: "new" }, ctxFor({
    model: { provider: "anthropic", id: "claude-sonnet" },
  }));
  assert.equal(reports.at(-1).event, "run_ended");

  await pi.emit("session_start", { reason: "new" }, ctxFor({ id: "session-2", model: null }));
  assert.equal(reports.at(-1).event, "run_started");
  assert.equal(reports.at(-1).runKey.nativeSessionId, "session-2");
  assert.equal(reports.at(-1).model, null, "a model from a previous session must not leak");
});

test("lifecycle reporting never blocks a Pi turn against a stalled server", {
  timeout: 10_000,
}, async (t) => {
  let received = 0;
  const server = createServer((request) => {
    received += 1;
    request.resume();
    // Never respond: a blocking telemetry handler would stall here.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const extension = createOrreryExtension({
    env: {
      ORRERY_URL: `http://127.0.0.1:${server.address().port}`,
      ORRERY_API_KEY: "stalled-key",
    },
    platform: "linux",
    harnessVersion: "1.8.0",
    hookTimeoutMs: 60,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  const ctx = ctxFor();

  const started = performance.now();
  await pi.emit("session_start", { reason: "startup" }, ctx);
  await pi.emit("turn_start", {}, ctx);
  await pi.emit("tool_execution_start", { args: { command: "slow" } }, ctx);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 100, `lifecycle handlers must not wait for telemetry, took ${elapsed}ms`);

  await sleep(120);
  assert.ok(received >= 1, "a report must still reach the stalled server");
});

test("session_shutdown awaits run_ended and bounds a stalled flush", async () => {
  let flushed = false;
  const extension = createOrreryExtension({
    env: {},
    platform: "linux",
    harnessVersion: "1.8.0",
    resolveCredentialsImpl: unconfigured,
    shutdownTimeoutMs: 250,
    deliverReportImpl: async (report) => {
      if (report.event === "run_ended") {
        await sleep(25);
        flushed = true;
      }
      return true;
    },
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  const ctx = ctxFor();
  await pi.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(flushed, false);
  await pi.emit("session_shutdown", { reason: "quit" }, ctx);
  assert.equal(flushed, true, "session_shutdown must await the run_ended report");

  const stalled = createOrreryExtension({
    env: {},
    platform: "linux",
    harnessVersion: "1.8.0",
    resolveCredentialsImpl: unconfigured,
    shutdownTimeoutMs: 100,
    deliverReportImpl: (report) => (
      report.event === "run_ended" ? new Promise(() => {}) : Promise.resolve(true)
    ),
  });
  const stalledPi = createMockPi();
  await stalled.setup(stalledPi.api);
  await stalledPi.emit("session_start", { reason: "startup" }, ctx);
  const started = performance.now();
  await stalledPi.emit("session_shutdown", { reason: "quit" }, ctx);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 80, `shutdown must allow a bounded flush, took ${elapsed}ms`);
  assert.ok(elapsed < 1000, `shutdown must never hang, took ${elapsed}ms`);
});

test("lifecycle reports reach a real reverse-proxied hook endpoint with allowlisted JSON", {
  timeout: 10_000,
}, async (t) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body,
    });
    response.writeHead(202, { "Content-Type": "text/plain" });
    response.end("accepted");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const extension = createOrreryExtension({
    env: {
      ORRERY_URL: `http://127.0.0.1:${server.address().port}/orrery`,
      ORRERY_API_KEY: "hook-secret",
    },
    platform: "linux",
    harnessVersion: "1.8.0",
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  await pi.emit("session_start", {
    reason: "startup",
    prompt: "SECRET_PROMPT",
  }, ctxFor({ model: { provider: "anthropic", id: "claude-sonnet" } }));

  await waitFor(() => requests.length === 1);
  const [request] = requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/orrery/api/runs/hook");
  assert.equal(request.headers.authorization, "Bearer hook-secret");

  const body = JSON.parse(request.body);
  assert.deepEqual(Object.keys(body), [
    "schema",
    "event",
    "runKey",
    "model",
    "harnessVersion",
    "at",
  ]);
  assert.equal(body.schema, "orrery.run.hook.v1");
  assert.equal(body.event, "run_started");
  assert.deepEqual(body.runKey, { harness: "pi", nativeSessionId: "session-1" });
  assert.equal(body.model, "anthropic/claude-sonnet");
  assert.equal(body.harnessVersion, "1.8.0");
  assert.match(body.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!request.body.includes("SECRET_PROMPT"),
    "hook payloads must never carry prompts");
});

test("lifecycle reporting refuses a hook redirect without following it", {
  timeout: 10_000,
}, async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    request.resume();
    response.writeHead(302, { location: "http://127.0.0.1:1/evil" });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const extension = createOrreryExtension({
    env: {
      ORRERY_URL: `http://127.0.0.1:${server.address().port}/orrery`,
      ORRERY_API_KEY: "hook-secret",
    },
    platform: "linux",
    harnessVersion: "1.8.0",
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  await pi.emit("session_start", { reason: "startup" }, ctxFor());

  await waitFor(() => seen.length >= 1);
  await sleep(50);
  assert.deepEqual(seen, ["/orrery/api/runs/hook"],
    "a redirect must never replay the bearer key to another target");
});

test("MCP registration uses exposure direct and preserves a reverse-proxy subpath", async () => {
  const extension = createOrreryExtension({
    env: {},
    platform: "linux",
    harnessVersion: "1.8.0",
    resolveCredentialsImpl: async () => ({
      url: new URL("https://orrery.example.test/gateway"),
      key: "secret-key",
    }),
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  assert.equal(typeof extension, "function");
  await extension(pi.api);

  assert.deepEqual(pi.servers, [{
    name: "orrery",
    config: {
      url: "https://orrery.example.test/gateway/mcp",
      headers: { Authorization: "Bearer secret-key" },
      exposure: "direct",
      timeout: 60,
    },
  }]);
  assert.equal(extension.state.mcp.status, "registered");
  assert.equal(extension.state.waitTool, "registered");
  assert.equal(pi.tools.get("orrery_wait_for_input").exposure, "direct");
});

test("MCP registration resolves the config.json Credential Source without ambient environment", async (t) => {
  const { configFile, key } = await configFixture(t, "https://orrery.example.test/reverse");
  const extension = createOrreryExtension({
    env: { ORRERY_CONFIG_FILE: configFile },
    platform: "linux",
    harnessVersion: "1.8.0",
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);

  assert.equal(pi.servers.length, 1);
  assert.equal(pi.servers[0].config.url, "https://orrery.example.test/reverse/mcp");
  assert.equal(pi.servers[0].config.headers.Authorization, `Bearer ${key}`);
});

test("MCP registration degrades gracefully when the runtime is absent, throws, or rejects", async () => {
  const runtime = {
    absent: "absent",
    throws: () => {
      throw new Error("--no-mcp replaced the MCP runtime");
    },
    rejects: async () => {
      throw new Error("the replacement MCP runtime rejected registration");
    },
  };
  for (const mode of Object.keys(runtime)) {
    const pi = createMockPi({ registerMcpServer: runtime[mode] });
    const extension = createOrreryExtension({
      env: {},
      platform: "linux",
      harnessVersion: "1.8.0",
      resolveCredentialsImpl: async () => ({
        url: "https://orrery.example.test",
        key: "secret-key",
      }),
      deliverReportImpl: async () => true,
    });

    await assert.doesNotReject(extension.setup(pi.api));
    assert.equal(pi.servers.length, 0, mode);
    assert.ok(pi.tools.has("orrery_wait_for_input"), `${mode} must still register the wait tool`);
    assert.ok(pi.handlers.has("session_start"), `${mode} must still register lifecycle hooks`);
    assert.equal(extension.state.mcp.status, mode === "absent" ? "unsupported" : "failed");
  }
});

test("headless contexts never call UI methods and warnings are guarded by hasUI", async () => {
  function fixture() {
    let calls = 0;
    let resolverCalls = 0;
    const extension = createOrreryExtension({
      env: {},
      platform: "linux",
      harnessVersion: "1.8.0",
      resolveCredentialsImpl: async () => {
        resolverCalls += 1;
        throw new Error("MCP disabled");
      },
      deliverReportImpl: async () => true,
    });
    return {
      extension,
      ui: { notify() { calls += 1; } },
      calls: () => calls,
      resolverCalls: () => resolverCalls,
    };
  }

  const headless = fixture();
  const headlessPi = createMockPi();
  await headless.extension.setup(headlessPi.api);
  assert.equal(headless.extension.state.mcp.status, "failed");
  assert.equal(headless.resolverCalls(), 1, "the failing resolver path must be reached");
  await headlessPi.emit("session_start", { reason: "startup" }, ctxFor({
    hasUI: false,
    ui: headless.ui,
  }));
  assert.equal(headless.calls(), 0, "hasUI false must never call ctx.ui.*");

  const visible = fixture();
  const visiblePi = createMockPi();
  await visible.extension.setup(visiblePi.api);
  assert.equal(visible.extension.state.mcp.status, "failed");
  assert.equal(visible.resolverCalls(), 1);
  await visiblePi.emit("session_start", { reason: "startup" }, ctxFor({
    hasUI: true,
    ui: visible.ui,
  }));
  await visiblePi.emit("session_start", { reason: "startup" }, ctxFor({
    hasUI: true,
    ui: visible.ui,
  }));
  assert.equal(visible.calls(), 1, "a registration warning is shown exactly once");
});

test("the native wait tool renews with the original claim and streams progress", async (t) => {
  let reads = 0;
  const renewals = [];
  const { baseUrl, requests, failures } = await startOrrery(t, (rpc) => {
    const name = rpc.params?.name;
    if (name === "list_issue_questions") {
      reads += 1;
      return {
        structuredContent: {
          questions: [{
            id: "question-1",
            runId: "run-1",
            status: reads === 1 ? "open" : "answered",
            answer: reads === 1 ? null : "yes",
          }],
        },
      };
    }
    if (name === "resume_work_session") {
      assert.deepEqual(rpc.params.arguments, { issueId: "issue-1", runId: "run-1" });
      return {
        structuredContent: {
          resume: {
            disposition: "active",
            session: {
              id: "session-1",
              stopRequested: false,
              leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
            },
          },
        },
      };
    }
    if (name === "renew_claim") {
      renewals.push(rpc.params.arguments);
      return { structuredContent: { session: { stopRequested: false } } };
    }
    throw new Error(`Unexpected MCP tool ${name}`);
  });
  const { configFile, key } = await configFixture(t, `${baseUrl}/gateway`);
  const extension = createOrreryExtension({
    env: { ORRERY_CONFIG_FILE: configFile },
    platform: "linux",
    harnessVersion: "1.8.0",
    waitOptions: { pollIntervalMs: 10, maxWaitMs: 1000 },
    mcpTimeoutMs: 2000,
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);

  const tool = pi.tools.get("orrery_wait_for_input");
  assert.equal(tool.name, WAIT_TOOL_SCHEMA.name);
  assert.equal(tool.label, "Orrery Wait for Input");
  assert.equal(tool.description, WAIT_TOOL_SCHEMA.description);
  assert.deepEqual(tool.parameters, WAIT_TOOL_SCHEMA.inputSchema);
  assert.equal(tool.exposure, "direct");

  const updates = [];
  const result = await tool.execute("call-1", {
    issueId: "issue-1",
    questionId: "question-1",
    runId: "run-1",
    sessionId: "session-1",
  }, undefined, (update) => updates.push(update), ctxFor());

  assert.deepEqual(failures, []);
  assert.deepEqual(renewals, [{ issueId: "issue-1", sessionId: "session-1" }],
    "renewal must send the original work-session ID");
  assert.equal(result.details.question.status, "answered");
  assert.equal(result.details.question.answer, "yes");
  assert.match(result.content[0].text, /answered/);
  assert.deepEqual(updates.map(({ details }) => details.status), ["open", "answered"]);
  assert.match(updates[0].content[0].text, /Orrery inbox open/);
  for (const request of requests) {
    assert.equal(request.url, "/gateway/mcp");
    assert.equal(request.headers.authorization, `Bearer ${key}`);
  }
});

test("the native wait tool aborts promptly on Pi's signal", async (t) => {
  const { baseUrl, failures } = await startOrrery(t, (rpc) => {
    const name = rpc.params?.name;
    if (name === "list_issue_questions") {
      return {
        structuredContent: {
          questions: [{ id: "question-1", runId: "run-1", status: "open" }],
        },
      };
    }
    if (name === "resume_work_session") {
      return {
        structuredContent: {
          resume: {
            disposition: "active",
            session: {
              id: "session-1",
              stopRequested: false,
              leaseExpiresAt: new Date(Date.now() + 240_000).toISOString(),
            },
          },
        },
      };
    }
    throw new Error(`Unexpected MCP tool ${name}`);
  });
  const extension = createOrreryExtension({
    env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: "secret-key" },
    platform: "linux",
    harnessVersion: "1.8.0",
    waitOptions: { pollIntervalMs: 5000, maxWaitMs: 10_000 },
    mcpTimeoutMs: 2000,
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  const tool = pi.tools.get("orrery_wait_for_input");
  const controller = new AbortController();
  const started = performance.now();
  const pending = tool.execute("call-1", {
    issueId: "issue-1",
    questionId: "question-1",
    runId: "run-1",
    sessionId: "session-1",
  }, controller.signal, undefined, ctxFor());
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `abort took ${elapsed}ms`);
  assert.deepEqual(failures, []);
});

test("the native wait tool refuses a 302 redirect", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    request.resume();
    response.writeHead(302, { location: "http://127.0.0.1:1/evil" });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const extension = createOrreryExtension({
    env: {
      ORRERY_URL: `http://127.0.0.1:${server.address().port}`,
      ORRERY_API_KEY: "secret-key",
    },
    platform: "linux",
    harnessVersion: "1.8.0",
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  const tool = pi.tools.get("orrery_wait_for_input");

  await assert.rejects(
    tool.execute("call-1", {
      issueId: "issue-1",
      questionId: "question-1",
      runId: "run-1",
      sessionId: "session-1",
    }, undefined, undefined, ctxFor()),
    /Could not reach Orrery MCP or read its response\./,
  );
  assert.deepEqual(seen, ["/mcp"], "a redirect must never be followed");
});

test("the native wait tool surfaces an actionable unconfigured error without a key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orrery-pi-missing-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missingConfig = join(directory, "missing.json");

  const extension = createOrreryExtension({
    env: { ORRERY_CONFIG_FILE: missingConfig },
    platform: "linux",
    harnessVersion: "1.8.0",
    deliverReportImpl: async () => true,
  });
  const pi = createMockPi();
  await extension.setup(pi.api);
  assert.equal(extension.state.mcp.status, "unconfigured");
  const tool = pi.tools.get("orrery_wait_for_input");

  await assert.rejects(
    tool.execute("call-1", {
      issueId: "issue-1",
      questionId: "question-1",
      runId: "run-1",
      sessionId: "session-1",
    }, undefined, undefined, ctxFor()),
    (error) => {
      assert.match(error.message, /Orrery is not configured/);
      assert.ok(error.message.includes(missingConfig),
        "the error must name the missing config file");
      return true;
    },
  );
});
