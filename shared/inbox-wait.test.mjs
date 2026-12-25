// Seam 4: pure cross-platform unit tests for the shared inbox wait and
// Streamable HTTP `/mcp` caller. These exercise the canonical module directly,
// with injected clocks, sleeps, credentials, and fetch so the suite stays
// hermetic and never touches an ambient `ORRERY_*` export.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { deliverReport } from "./hook-runtime.mjs";
import {
  OrreryMcpError,
  WAIT_TOOL_SCHEMA,
  createMcpClient,
  parseMcpResponse,
  toolResult,
  waitForInput,
} from "./inbox-wait.mjs";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const ARGS = {
  issueId: "issue",
  questionId: "question",
  runId: "run",
  sessionId: "session",
};
const FRESH_LEASE = new Date(NOW + 240_000).toISOString();
const DUE_LEASE = new Date(NOW + 30_000).toISOString();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(body) {
  const data = JSON.stringify(body);
  return new Response(`event: message\r\ndata: ${data}\r\n\r\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A question row for `list_issue_questions`. */
function question(status, overrides = {}) {
  return {
    id: ARGS.questionId,
    runId: ARGS.runId,
    status,
    answer: status === "answered" ? "yes" : null,
    ...overrides,
  };
}

/** A resumed active claim for `resume_work_session`. */
function activeClaim(leaseExpiresAt, overrides = {}) {
  return {
    resume: {
      disposition: "active",
      session: {
        id: ARGS.sessionId,
        stopRequested: false,
        leaseExpiresAt,
      },
      ...overrides,
    },
  };
}

test("the wait tool schema is stable and complete", () => {
  assert.equal(WAIT_TOOL_SCHEMA.name, "orrery_wait_for_input");
  assert.match(WAIT_TOOL_SCHEMA.description, /20 seconds/);
  assert.deepEqual(WAIT_TOOL_SCHEMA.inputSchema.required,
    ["issueId", "questionId", "runId", "sessionId"]);
  for (const field of WAIT_TOOL_SCHEMA.inputSchema.required) {
    assert.equal(WAIT_TOOL_SCHEMA.inputSchema.properties[field].type, "string");
    assert.equal(WAIT_TOOL_SCHEMA.inputSchema.properties[field].minLength, 1);
  }
});

test("parseMcpResponse reads JSON and stateless SSE replies by request ID", () => {
  const json = { jsonrpc: "2.0", id: 7, result: { ok: true } };
  assert.deepEqual(parseMcpResponse(JSON.stringify(json), "application/json", 7), json);

  const sse = [
    "event: message",
    `data: ${JSON.stringify({ jsonrpc: "2.0", id: "other", result: { wrong: true } })}`,
    "",
    "event: message",
    `data: ${JSON.stringify(json)}`,
    "",
  ].join("\r\n");
  assert.deepEqual(parseMcpResponse(sse, "text/event-stream; charset=utf-8", 7), json);

  assert.throws(
    () => parseMcpResponse(JSON.stringify(json), "application/json", 8),
    (error) => error instanceof OrreryMcpError
      && error.message === "Orrery returned no matching MCP response.",
  );
  assert.throws(
    () => parseMcpResponse("not a reply", "text/plain", 7),
    /no matching MCP response/,
  );
});

test("toolResult mirrors the value in text and structured content", () => {
  const value = { question: { id: "q", status: "open" } };
  assert.deepEqual(toolResult(value), {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  });
  assert.deepEqual(toolResult(value, true), {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError: true,
  });
});

test("createMcpClient authenticates, preserves a reverse-proxy subpath, and tracks the protocol version", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const request = JSON.parse(init.body);
    requests.push({ url, init, request });
    if (request.method === "initialize") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: { protocolVersion: "2025-06-18" },
      });
    }
    if (request.method === "tools/list") {
      return sseResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: { tools: [{ name: "list_projects" }] },
      });
    }
    return jsonResponse({
      jsonrpc: "2.0",
      id: request.id,
      result: { structuredContent: { projects: [{ id: "project" }] } },
    });
  };
  const client = createMcpClient({
    fetchImpl,
    resolveCredentialsImpl: async () => ({
      url: new URL("https://orrery.example.test/gateway"),
      key: "secret-key",
    }),
  });

  const initialized = await client.forward({
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
  });
  assert.equal(initialized.result.protocolVersion, "2025-06-18");
  const listed = await client.forward({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  assert.deepEqual(listed.result.tools, [{ name: "list_projects" }]);
  const called = await client.callTool("list_projects", { workspaceId: "workspace" });
  assert.deepEqual(called, { projects: [{ id: "project" }] });

  assert.equal(requests.length, 3);
  for (const { url, init } of requests) {
    assert.equal(url.href, "https://orrery.example.test/gateway/mcp");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer secret-key");
    assert.equal(init.headers.Accept, "application/json, text/event-stream");
    assert.ok(init.signal instanceof AbortSignal);
  }
  assert.equal(requests[0].init.headers["MCP-Protocol-Version"], undefined);
  assert.equal(requests[1].init.headers["MCP-Protocol-Version"], "2025-06-18");
  assert.equal(requests[2].init.headers["MCP-Protocol-Version"], "2025-06-18");
  assert.equal(requests[2].request.params.name, "list_projects");
  assert.deepEqual(requests[2].request.params.arguments, { workspaceId: "workspace" });
});

test("createMcpClient refuses an HTTP redirect without following it", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    response.writeHead(302, { location: "http://127.0.0.1:1/evil" });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const client = createMcpClient({
    resolveCredentialsImpl: async () => ({
      url: `http://127.0.0.1:${server.address().port}/orrery`,
      key: "secret-key",
    }),
  });
  await assert.rejects(
    client.forward({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    /fetch failed|redirect/i,
  );
  assert.deepEqual(seen, ["/orrery/mcp"], "a 302 must never be followed");
});

test("createMcpClient aborts an in-flight fetch through the caller signal", async () => {
  const controller = new AbortController();
  const client = createMcpClient({
    resolveCredentialsImpl: async () => ({ url: "https://orrery.example.test", key: "secret" }),
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      queueMicrotask(() => controller.abort());
    }),
  });
  await assert.rejects(
    client.forward({ jsonrpc: "2.0", id: 1, method: "initialize" }, controller.signal),
    (error) => error.name === "AbortError",
  );
});

test("createMcpClient cancels a notification response and reports tool errors", async () => {
  let cancelled = 0;
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.method === "notifications/initialized") {
      return {
        ok: true,
        headers: new Headers(),
        body: { cancel: async () => { cancelled += 1; } },
      };
    }
    return jsonResponse({
      jsonrpc: "2.0",
      id: request.id,
      result: { isError: true, structuredContent: { code: "session_required" } },
    });
  };
  const client = createMcpClient({
    fetchImpl,
    resolveCredentialsImpl: async () => ({ url: "https://orrery.example.test", key: "secret" }),
  });

  assert.equal(await client.forward({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  }), undefined);
  assert.equal(cancelled, 1);
  await assert.rejects(
    client.callTool("renew_claim", { issueId: "issue", sessionId: "session" }),
    (error) => error instanceof OrreryMcpError
      && error.message === "Orrery could not renew_claim (session_required).",
  );

  const errorClient = createMcpClient({
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "bad arguments" },
      });
    },
    resolveCredentialsImpl: async () => ({ url: "https://orrery.example.test", key: "secret" }),
  });
  await assert.rejects(
    errorClient.callTool("list_issue_questions", { issueId: "issue" }),
    /Orrery could not list_issue_questions\./,
  );
});

test("waitForInput rejects missing, blank, and non-string identifiers", async () => {
  const callTool = async () => {
    throw new Error("validation must run before any MCP call");
  };
  for (const field of Object.keys(ARGS)) {
    await assert.rejects(
      waitForInput({ ...ARGS, [field]: "" }, { callTool }),
      /Provide issueId, questionId, runId and sessionId\./,
    );
    await assert.rejects(
      waitForInput({ ...ARGS, [field]: 7 }, { callTool }),
      /Provide issueId, questionId, runId and sessionId\./,
    );
  }
  await assert.rejects(waitForInput(null, { callTool }), /Provide issueId/);
  await assert.rejects(waitForInput(ARGS, {}), /Provide a callTool function/);
});

test("waitForInput returns a closed question without inspecting the claim", async () => {
  for (const status of ["answered", "paused", "fallback_used"]) {
    const calls = [];
    const result = await waitForInput(ARGS, {
      callTool: async (name) => {
        calls.push(name);
        return { questions: [question(status)] };
      },
    });
    assert.deepEqual(calls, ["list_issue_questions"], status);
    assert.equal(result.structuredContent.question.status, status);
  }
});

test("waitForInput rejects a stale session before any renewal", async () => {
  const calls = [];
  await assert.rejects(
    waitForInput(ARGS, {
      callTool: async (name) => {
        calls.push(name);
        if (name === "list_issue_questions") return { questions: [question("open")] };
        return {
          resume: {
            disposition: "active",
            session: { id: "replacement-session", leaseExpiresAt: DUE_LEASE },
          },
        };
      },
    }),
    /This run no longer holds the specified active claim\./,
  );
  assert.deepEqual(calls, ["list_issue_questions", "resume_work_session"]);
});

test("waitForInput honours stopRequested from resume and from renewal", async () => {
  const resumes = [];
  const result = await waitForInput(ARGS, {
    callTool: async (name) => {
      resumes.push(name);
      if (name === "list_issue_questions") return { questions: [question("open")] };
      return activeClaim(FRESH_LEASE, {
        session: {
          id: ARGS.sessionId,
          stopRequested: true,
          stopRequestedAt: "2026-12-25T10:00:00Z",
          stopReason: "Switching priorities",
          leaseExpiresAt: FRESH_LEASE,
        },
      });
    },
  });
  assert.deepEqual(resumes, ["list_issue_questions", "resume_work_session"]);
  assert.equal(result.structuredContent.question.status, "open");
  assert.equal(result.structuredContent.stopRequested, true);
  assert.equal(result.structuredContent.stopRequestedAt, "2026-12-25T10:00:00Z");
  assert.equal(result.structuredContent.stopReason, "Switching priorities");

  for (const leaseExpiresAt of [undefined, "not-a-date", DUE_LEASE]) {
    const calls = [];
    const stopped = await waitForInput(ARGS, {
      nowImpl: () => NOW,
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === "list_issue_questions") return { questions: [question("open")] };
        if (name === "resume_work_session") return activeClaim(leaseExpiresAt);
        return {
          session: {
            stopRequested: true,
            stopRequestedAt: "2026-12-25T10:05:00Z",
            stopReason: "Human took over",
          },
        };
      },
    });
    assert.deepEqual(calls.map(({ name }) => name), [
      "list_issue_questions",
      "resume_work_session",
      "renew_claim",
    ], String(leaseExpiresAt));
    assert.deepEqual(calls[2].args, { issueId: ARGS.issueId, sessionId: ARGS.sessionId });
    assert.equal(stopped.structuredContent.stopRequested, true);
    assert.equal(stopped.structuredContent.stopRequestedAt, "2026-12-25T10:05:00Z");
    assert.equal(stopped.structuredContent.stopReason, "Human took over");
  }

  // Omitted stop metadata stays omitted instead of adding undefined/null keys.
  const bareStopped = await waitForInput(ARGS, {
    callTool: async (name) => {
      if (name === "list_issue_questions") return { questions: [question("open")] };
      return activeClaim(FRESH_LEASE, {
        session: { id: ARGS.sessionId, stopRequested: true, leaseExpiresAt: FRESH_LEASE },
      });
    },
  });
  assert.equal(bareStopped.structuredContent.stopRequested, true);
  assert.equal(Object.hasOwn(bareStopped.structuredContent, "stopRequestedAt"), false);
  assert.equal(Object.hasOwn(bareStopped.structuredContent, "stopReason"), false);
});

test("waitForInput renews only due or missing leases with the original session ID", async () => {
  const cases = [
    { leaseExpiresAt: undefined, renew: true },
    { leaseExpiresAt: "not-a-date", renew: true },
    { leaseExpiresAt: DUE_LEASE, renew: true },
    { leaseExpiresAt: FRESH_LEASE, renew: false },
  ];
  for (const { leaseExpiresAt, renew } of cases) {
    const calls = [];
    let polls = 0;
    const result = await waitForInput(ARGS, {
      nowImpl: () => NOW,
      pollIntervalMs: 10,
      maxWaitMs: 1000,
      sleepImpl: async () => {},
      perfNowImpl: () => 0,
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === "list_issue_questions") {
          polls += 1;
          return { questions: [question(polls === 1 ? "open" : "answered")] };
        }
        if (name === "resume_work_session") return activeClaim(leaseExpiresAt);
        return { session: { stopRequested: false } };
      },
    });
    const expected = ["list_issue_questions", "resume_work_session"];
    if (renew) expected.push("renew_claim");
    expected.push("list_issue_questions");
    assert.deepEqual(calls.map(({ name }) => name), expected, String(leaseExpiresAt));
    if (renew) {
      assert.deepEqual(calls[2].args, { issueId: ARGS.issueId, sessionId: ARGS.sessionId });
    }
    assert.equal(result.structuredContent.question.status, "answered");
  }
});

test("waitForInput reports progress across every poll cycle with injectable clocks", async () => {
  let clock = 0;
  const delays = [];
  const progress = [];
  let polls = 0;
  const result = await waitForInput(ARGS, {
    nowImpl: () => NOW,
    perfNowImpl: () => clock,
    sleepImpl: async (ms) => {
      delays.push(ms);
      clock += ms;
    },
    pollIntervalMs: 250,
    maxWaitMs: 1000,
    onProgress: (update) => progress.push(update),
    callTool: async (name) => {
      if (name === "list_issue_questions") {
        polls += 1;
        return { questions: [question(polls < 3 ? "open" : "answered")] };
      }
      return activeClaim(FRESH_LEASE);
    },
  });

  assert.deepEqual(delays, [250, 250]);
  assert.deepEqual(progress, [
    { status: "open", elapsedMs: 0, remainingMs: 1000 },
    { status: "open", elapsedMs: 250, remainingMs: 750 },
    { status: "answered", elapsedMs: 500, remainingMs: 500 },
  ]);
  assert.equal(result.structuredContent.question.status, "answered");
});

test("waitForInput survives a throwing progress callback", async () => {
  const result = await waitForInput(ARGS, {
    nowImpl: () => NOW,
    onProgress: () => {
      throw new Error("progress sink is broken");
    },
    callTool: async (name) => {
      if (name === "list_issue_questions") return { questions: [question("answered")] };
      return activeClaim(FRESH_LEASE);
    },
  });
  assert.equal(result.structuredContent.question.status, "answered");
});

test("waitForInput aborts immediately while sleeping", async () => {
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(
    waitForInput(ARGS, {
      signal: controller.signal,
      nowImpl: () => NOW,
      callTool: async (name) => {
        calls.push(name);
        if (name === "list_issue_questions") return { questions: [question("open")] };
        return activeClaim(FRESH_LEASE);
      },
      sleepImpl: (_ms, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("This operation was aborted", "AbortError"));
        }, { once: true });
        controller.abort();
      }),
    }),
    (error) => error.name === "AbortError",
  );
  assert.deepEqual(calls, ["list_issue_questions", "resume_work_session"]);
});

test("waitForInput stops polling at maxWaitMs and returns the last open question", async () => {
  let clock = 0;
  const delays = [];
  const calls = [];
  const result = await waitForInput(ARGS, {
    nowImpl: () => NOW,
    perfNowImpl: () => clock,
    sleepImpl: async (ms) => {
      delays.push(ms);
      clock += ms;
    },
    pollIntervalMs: 200,
    maxWaitMs: 500,
    callTool: async (name) => {
      calls.push(name);
      if (name === "list_issue_questions") return { questions: [question("open")] };
      return activeClaim(FRESH_LEASE);
    },
  });
  assert.deepEqual(delays, [200, 200, 100]);
  assert.equal(calls.filter((name) => name === "list_issue_questions").length, 4);
  assert.equal(result.structuredContent.question.status, "open");
});

test("deliverReport posts a report with explicit credentials and refuses redirects", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response("accepted", { status: 202 });
  };
  const accepted = await deliverReport({ schema: "orrery.run.hook.v1", event: "run_started" }, {
    credentials: { url: new URL("https://orrery.example.test/gateway"), key: "secret-key" },
    fetchImpl,
    timeoutMs: 250,
  });
  assert.equal(accepted, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.href, "https://orrery.example.test/gateway/api/runs/hook");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(requests[0].init.headers.authorization, "Bearer secret-key");
  assert.equal(requests[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    schema: "orrery.run.hook.v1",
    event: "run_started",
  });
  assert.ok(requests[0].init.signal instanceof AbortSignal);
});

test("deliverReport resolves injected credentials from an explicit env", async () => {
  const env = { ORRERY_URL: "https://orrery.example.test/reverse", ORRERY_API_KEY: "env-key" };
  const requests = [];
  const accepted = await deliverReport({ event: "run_heartbeat" }, {
    env,
    platform: "linux",
    resolveCredentialsImpl: async ({ env: received, platform }) => {
      assert.equal(platform, "linux");
      return { url: new URL(received.ORRERY_URL), key: received.ORRERY_API_KEY };
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response("", { status: 200 });
    },
  });
  assert.equal(accepted, true);
  assert.equal(requests[0].url.href, "https://orrery.example.test/reverse/api/runs/hook");
});

test("deliverReport reaches HTTP-error and network-error branches with one fetch and never throws", async () => {
  const httpCalls = [];
  const rejected = await deliverReport({ event: "run_started" }, {
    credentials: { url: "https://orrery.example.test", key: "secret-key" },
    env: {},
    timeoutMs: 250,
    fetchImpl: async (url, init) => {
      httpCalls.push({ url, init });
      return new Response("nope", { status: 500 });
    },
  });
  assert.equal(rejected, false);
  assert.equal(httpCalls.length, 1, "the HTTP 500 branch must issue exactly one fetch");

  let networkCalls = 0;
  const failed = await deliverReport({ event: "run_started" }, {
    credentials: { url: "https://orrery.example.test", key: "secret-key" },
    env: {},
    timeoutMs: 250,
    fetchImpl: async () => {
      networkCalls += 1;
      throw new Error("network down");
    },
  });
  assert.equal(failed, false);
  assert.equal(networkCalls, 1, "the network-throw branch must issue exactly one fetch");
});

test("deliverReport refuses invalid explicit credentials without fetching", async () => {
  const invalid = [
    { url: "ftp://orrery.example.test", key: "secret-key" },
    { url: "https://user:pass@orrery.example.test", key: "secret-key" },
    { url: "https://orrery.example.test?token=1", key: "secret-key" },
    { url: "https://orrery.example.test#fragment", key: "secret-key" },
    { url: "not a url", key: "secret-key" },
    { url: 42, key: "secret-key" },
    { url: "https://orrery.example.test", key: "   " },
    { url: "https://orrery.example.test", key: "" },
  ];
  for (const credentials of invalid) {
    let calls = 0;
    assert.equal(await deliverReport({ event: "run_started" }, {
      credentials,
      env: {},
      timeoutMs: 250,
      fetchImpl: async () => {
        calls += 1;
        return new Response("", { status: 200 });
      },
    }), false, JSON.stringify(credentials));
    assert.equal(calls, 0, `invalid credentials must not fetch: ${JSON.stringify(credentials)}`);
  }

  let resolveCalls = 0;
  assert.equal(await deliverReport({ event: "run_started" }, {
    env: {},
    resolveCredentialsImpl: async () => {
      resolveCalls += 1;
      throw new Error("no credentials");
    },
    fetchImpl: async () => {
      throw new Error("fetch must not run without credentials");
    },
  }), false);
  assert.equal(resolveCalls, 1);
});

test("deliverReport keeps a bounded timeout when timeoutMs is zero, negative, or NaN", async () => {
  for (const timeoutMs of [0, -50, Number.NaN]) {
    let sawSignal;
    let guard;
    let result;
    try {
      result = await Promise.race([
        deliverReport({ event: "run_started" }, {
          credentials: { url: "https://orrery.example.test", key: "secret-key" },
          env: { ORRERY_HOOK_TIMEOUT_MS: "25" },
          timeoutMs,
          fetchImpl: (_url, { signal }) => {
            sawSignal = signal;
            return new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        }),
        new Promise((resolve) => {
          // Node 22's AbortSignal.timeout() timer is unreffed, so keep this
          // bounded guard timer reffed and clear it in finally.
          guard = setTimeout(() => resolve("unbounded"), 1000);
        }),
      ]);
    } finally {
      clearTimeout(guard);
    }
    assert.equal(result, false, `timeoutMs=${String(timeoutMs)} must fall back to a bounded timeout`);
    assert.ok(sawSignal instanceof AbortSignal);
  }
});

test("deliverReport swallows an already-aborted caller signal", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(await deliverReport({ event: "run_started" }, {
    credentials: { url: "https://orrery.example.test", key: "secret-key" },
    env: {},
    timeoutMs: 250,
    signal: controller.signal,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), false);
});
