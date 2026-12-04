// Unit tests for the Google Antigravity run-reporting hook.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HARNESS, HOOK_SCHEMA, buildReport, hookEndpoint, mapEvent, run } from "./report-hook.mjs";

const HOOK_PATH = fileURLToPath(new URL("./report-hook.mjs", import.meta.url));
const AT = "2026-12-05T12:00:00.000Z";
const CONVERSATION = "ec33ebf9-0cba-4100-8142-c61503f6c587";

/**
 * The only variables a child process inherits from this developer's shell.
 * Nothing else — in particular no ambient `ORRERY_*` export and no real
 * `~/.config/orrery/config.json` lookup — may satisfy a test by accident.
 */
const SAFE_BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];

/** A realistic Antigravity payload: camelCase system metadata plus private fields. */
const payload = (overrides = {}) => ({
  hookEventName: "SessionStart",
  conversationId: CONVERSATION,
  modelName: "gemini-3.6-flash-medium",
  cwd: "/workspace/project",
  workspacePaths: ["/workspace/project"],
  transcriptPath: `/home/private/transcript.jsonl`,
  artifactDirectoryPath: "/home/private/artifacts",
  lastUserInput: "PRIVATE_PROMPT_MARKER",
  ...overrides,
});

/** A minimal child environment: the safe baseline plus explicit test variables only. */
function cleanEnv(overrides = {}) {
  const env = {};
  for (const name of SAFE_BASELINE_ENV_VARS) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, ...overrides };
}

/** Spawn the real hook with an explicit stdout mode, never inheriting ORRERY_* from this process. */
function runHook(input, env = {}, stdoutMode = null) {
  return new Promise((done) => {
    const argv = [HOOK_PATH];
    if (stdoutMode !== null) argv.push(`--stdout=${stdoutMode}`);
    const child = spawn(process.execPath, argv, { env: cleanEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.on("error", () => {
      clearTimeout(timer);
      done({ code: -1, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function capturedServer(t) {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      received.push({ url: request.url, headers: request.headers, body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"accepted":true}');
    });
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { server, received };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test("session and invocation events map onto the contract run key", () => {
  const report = buildReport(payload(), { at: AT });
  assert.deepEqual(report, {
    schema: HOOK_SCHEMA,
    event: "run_started",
    runKey: { harness: HARNESS, nativeSessionId: CONVERSATION },
    runId: null,
    model: "gemini-3.6-flash-medium",
    harnessVersion: null,
    at: AT,
  });
  assert.equal(HARNESS, "antigravity");
});

test("PreInvocation starts the run so turn 2 revives a run ended by a fully idle Stop", () => {
  // Orrery never revives an explicitly ended run on a heartbeat, so the turn-start
  // hook must be a start, exactly like Claude Code's UserPromptSubmit.
  assert.equal(mapEvent(payload({ hookEventName: "PreInvocation" })), "run_started");
  assert.equal(mapEvent(payload({ hookEventName: "SessionStart" })), "run_started");
});

test("invocation and tool events are heartbeats, never leases", () => {
  for (const name of ["PostInvocation", "PreToolUse", "PostToolUse"]) {
    assert.equal(mapEvent(payload({ hookEventName: name })), "run_heartbeat", name);
  }
});

test("Stop ends the run only when Antigravity reports the agent fully idle", () => {
  const stop = (extra) => payload({ hookEventName: "Stop", ...extra });
  assert.equal(mapEvent(stop({ fullyIdle: true })), "run_ended");
  assert.equal(mapEvent(stop({ fullyIdle: false })), "run_heartbeat");
  assert.equal(mapEvent(stop({ fullyIdle: "true" })), "run_heartbeat");
  assert.equal(mapEvent(stop({})), "run_heartbeat");
  assert.equal(buildReport(stop({ fullyIdle: true }), { at: AT }).event, "run_ended");
  assert.equal(buildReport(stop({ fullyIdle: false }), { at: AT }).event, "run_heartbeat");
});

test("unknown events and payloads without a conversation id are dropped, never merged", () => {
  assert.equal(mapEvent(payload({ hookEventName: "SessionEnd" })), null);
  assert.equal(buildReport(payload({ hookEventName: "SessionEnd" })), null);
  assert.equal(buildReport(payload({ conversationId: "" })), null);
  assert.equal(buildReport(payload({ conversationId: "   " })), null);
  assert.equal(buildReport(payload({ conversationId: undefined })), null);
  assert.equal(buildReport(null), null);
  assert.equal(buildReport([]), null);
  assert.equal(buildReport("not an object"), null);
});

test("missing metadata stays null instead of being invented", () => {
  const bare = { hookEventName: "PostToolUse", conversationId: CONVERSATION };
  const report = buildReport(bare, { at: AT });
  assert.equal(report.model, null);
  // Antigravity sends no harness version field at all.
  assert.equal(report.harnessVersion, null);
  assert.equal(report.runId, null);
});

test("the POST body is allowlisted: no prompt, transcript, artifact path, or tool argument is copied", async (t) => {
  const { server, received } = capturedServer(t);
  const url = await listen(server);
  const result = await runHook(
    JSON.stringify(payload({
      hookEventName: "PreToolUse",
      stepIdx: 19,
      toolCall: {
        id: "toolu_01",
        name: "run_command",
        args: { CommandLine: "PRIVATE_TOOL_INPUT_MARKER" },
      },
    })),
    { ORRERY_URL: url, ORRERY_API_KEY: "unit-test-key-not-a-real-secret" },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(received.length, 1);
  assert.equal(received[0].url, "/api/runs/hook");
  assert.equal(received[0].headers.authorization, "Bearer unit-test-key-not-a-real-secret");
  const sent = JSON.parse(received[0].body);
  assert.deepEqual(Object.keys(sent).toSorted(), [
    "at",
    "event",
    "harnessVersion",
    "model",
    "runId",
    "runKey",
    "schema",
  ]);
  assert.equal(sent.event, "run_heartbeat");
  for (const secret of [
    "PRIVATE_PROMPT_MARKER",
    "PRIVATE_TOOL_INPUT_MARKER",
    "/home/private",
    "run_command",
    "toolu_01",
    "unit-test-key-not-a-real-secret",
  ]) {
    assert.ok(!received[0].body.includes(secret), `${secret} leaked into the request body`);
  }
});

test("a tool error message is never read or forwarded", async (t) => {
  const { server, received } = capturedServer(t);
  const url = await listen(server);
  await runHook(
    JSON.stringify(payload({ hookEventName: "PostToolUse", error: "PRIVATE_TOOL_RESPONSE_MARKER" })),
    { ORRERY_URL: url, ORRERY_API_KEY: "unit-test-key-not-a-real-secret" },
  );
  assert.equal(received.length, 1);
  assert.ok(!received[0].body.includes("PRIVATE_TOOL_RESPONSE_MARKER"));
});

test("a multi-turn conversation revives the ended run on PreInvocation", async (t) => {
  const { server, received } = capturedServer(t);
  const url = await listen(server);
  const env = { ORRERY_URL: url, ORRERY_API_KEY: "unit-test-key-not-a-real-secret" };
  const turn = [
    { hookEventName: "SessionStart" },
    { hookEventName: "PreInvocation", invocationNum: 0 },
    { hookEventName: "PostInvocation", invocationNum: 0 },
    { hookEventName: "Stop", executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
    { hookEventName: "PreInvocation", invocationNum: 0 },
    { hookEventName: "Stop", executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: false },
  ];
  for (const extra of turn) {
    const result = await runHook(JSON.stringify(payload(extra)), env);
    assert.equal(result.code, 0);
  }
  assert.deepEqual(
    received.map((request) => JSON.parse(request.body).event),
    ["run_started", "run_started", "run_heartbeat", "run_ended", "run_started", "run_heartbeat"],
  );
  for (const request of received) {
    assert.deepEqual(JSON.parse(request.body).runKey, {
      harness: "antigravity",
      nativeSessionId: CONVERSATION,
    });
  }
});

test("the declared stdout modes are emitted even on empty or malformed stdin", async () => {
  for (const stdin of ["", "{not json", "[]", "null", JSON.stringify(payload({ hookEventName: "PreToolUse" }))]) {
    // Unconfigured on purpose: the stdout contract must not depend on delivery.
    const allow = await runHook(stdin, { ORRERY_CONFIG_FILE: "/nonexistent/config.json" }, "decision-allow");
    assert.equal(allow.code, 0, `decision-allow stdin=${JSON.stringify(stdin)}`);
    assert.equal(allow.stdout, '{"decision":"allow"}\n', `decision-allow stdin=${JSON.stringify(stdin)}`);
    assert.equal(allow.stderr, "");

    const empty = await runHook(stdin, { ORRERY_CONFIG_FILE: "/nonexistent/config.json" }, "empty-json");
    assert.equal(empty.code, 0, `empty-json stdin=${JSON.stringify(stdin)}`);
    assert.equal(empty.stdout, "{}\n", `empty-json stdin=${JSON.stringify(stdin)}`);
    assert.equal(empty.stderr, "");

    const none = await runHook(stdin, { ORRERY_CONFIG_FILE: "/nonexistent/config.json" });
    assert.equal(none.code, 0, `none stdin=${JSON.stringify(stdin)}`);
    assert.equal(none.stdout, "", `none stdin=${JSON.stringify(stdin)}`);
  }
});

test("an unconfigured hook and an unreachable Orrery are silent exit-0 no-ops", async () => {
  const unconfigured = await runHook(JSON.stringify(payload()), {
    ORRERY_URL: "",
    ORRERY_API_KEY: "",
    ORRERY_API_KEY_FILE: "/nonexistent/key",
  });
  assert.equal(unconfigured.code, 0);
  assert.equal(unconfigured.stdout, "");

  const unreachable = await runHook(JSON.stringify(payload()), {
    ORRERY_URL: "http://127.0.0.1:1",
    ORRERY_API_KEY: "unit-test-key-not-a-real-secret",
    ORRERY_HOOK_TIMEOUT_MS: "250",
  });
  assert.equal(unreachable.code, 0);
  assert.equal(unreachable.stdout, "");
  assert.equal(unreachable.stderr, "");
});

test("hookEndpoint preserves reverse-proxy subpaths and rejects unsafe URLs", () => {
  assert.equal(
    hookEndpoint("https://orrery.example.com/subpath")?.href,
    "https://orrery.example.com/subpath/api/runs/hook",
  );
  assert.equal(hookEndpoint("https://user:pass@orrery.example.com"), null);
  assert.equal(hookEndpoint("https://orrery.example.com?x=1"), null);
  assert.equal(hookEndpoint("ftp://orrery.example.com"), null);
});

test("run preserves ORRERY_URL subpaths and refuses redirects", async () => {
  let seen = null;
  await run(
    { ORRERY_URL: "https://orrery.example.com/orrery", ORRERY_API_KEY: "test-key" },
    async (url, init) => {
      seen = { url: url.href, redirect: init.redirect };
      return { status: 200 };
    },
    () => payload(),
  );
  assert.deepEqual(seen, {
    url: "https://orrery.example.com/orrery/api/runs/hook",
    redirect: "error",
  });
});

test("a 302 redirect from Orrery is refused without following and exits 0", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    if (request.url === "/api/runs/hook") {
      response.writeHead(302, { location: "/redirected" });
      response.end();
      return;
    }
    response.writeHead(200);
    response.end();
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const url = await listen(server);
  const result = await runHook(JSON.stringify(payload()), {
    ORRERY_URL: url,
    ORRERY_API_KEY: "unit-test-key-not-a-real-secret",
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.deepEqual(seen, ["/api/runs/hook"]);
});
