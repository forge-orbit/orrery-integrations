// Unit tests for the Devin CLI / Devin Desktop run-reporting hook.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReport, endpoint, HARNESS, mapEvent, SCHEMA } from "./report-hook.mjs";

const HOOK_PATH = fileURLToPath(new URL("./report-hook.mjs", import.meta.url));
const AT = "2026-12-05T12:00:00.000Z";
const SESSION = "3f8d1c2a-0b1e-4a7c-9f21-6d0a5b8c4e11";

const hook = (overrides = {}) => ({
  hook_event_name: "SessionStart",
  session_id: SESSION,
  prompt_id: "b71e9d40-1c2b-4f0a-9a11-2f7c5d3e8b90",
  source: "startup",
  ...overrides,
});

/** Variables a harness always passes through, independent of any Orrery setting. */
const SAFE_BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];

/**
 * The child environment a harness would actually hand the hook.
 *
 * Only the safe baseline is inherited from this process; every Orrery variable
 * must be supplied by the test. Dropping the ambient environment means a
 * developer's own `ORRERY_*` exports, `XDG_CONFIG_HOME`, and `APPDATA` can never
 * satisfy a test by accident or point it at a live server.
 */
function cleanEnv(overrides = {}) {
  const env = {};
  for (const name of SAFE_BASELINE_ENV_VARS) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, ...overrides };
}

function runHook(input, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [HOOK_PATH], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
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

test("the child environment is hermetic: only the safe baseline plus explicit overrides", () => {
  const env = cleanEnv({ ORRERY_URL: "http://127.0.0.1:1" });
  // Every key must be a safe baseline variable or an override this test passed in.
  // An ambient spread would leak the developer's own exports and config location here.
  assert.deepEqual(
    Object.keys(env).filter((name) => !SAFE_BASELINE_ENV_VARS.includes(name)).toSorted(),
    ["ORRERY_URL"],
  );
  for (const name of ["ORRERY_API_KEY", "ORRERY_CONFIG_FILE", "XDG_CONFIG_HOME", "APPDATA"]) {
    assert.equal(env[name], undefined, `${name} must never leak in from the ambient environment`);
  }
});

test("SessionStart maps to run_started with the contract run key", () => {
  const report = buildReport(hook(), { at: AT });
  assert.deepEqual(report, {
    schema: SCHEMA,
    event: "run_started",
    runKey: { harness: HARNESS, nativeSessionId: SESSION },
    runId: null,
    model: null,
    harnessVersion: null,
    at: AT,
  });
  assert.equal(HARNESS, "devin");
});

test("a resumed session still starts the same run, not a new one", () => {
  assert.equal(mapEvent(hook({ source: "resume" })), "run_started");
  assert.equal(buildReport(hook({ source: "resume" }), { at: AT }).event, "run_started");
  assert.equal(buildReport(hook({ source: "resume" }), { at: AT }).runKey.nativeSessionId, SESSION);
});

test("prompt, tool, stop, and compaction events are heartbeats; SessionEnd ends the run", () => {
  for (const name of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PostCompaction"]) {
    assert.equal(mapEvent(hook({ hook_event_name: name })), "run_heartbeat", name);
  }
  assert.equal(mapEvent(hook({ hook_event_name: "SessionEnd" })), "run_ended");
  const ended = buildReport(hook({ hook_event_name: "SessionEnd", reason: "exit" }), { at: AT });
  assert.equal(ended.event, "run_ended");
  assert.ok(!("agentId" in ended));
  assert.ok(!("agentType" in ended));
});

test("Devin has no subagent hooks, so no child event is ever emitted", () => {
  for (const name of ["SubagentStart", "SubagentStop", "PermissionRequest", "PreCompact", "Unknown"]) {
    assert.equal(mapEvent(hook({ hook_event_name: name })), null, name);
    assert.equal(buildReport(hook({ hook_event_name: name }), { at: AT }), null, name);
  }
});

test("model and version are always null because Devin sends neither", () => {
  // Even when a look-alike field is present, the mapper must not read it.
  const report = buildReport(
    hook({ model: "swe-2.1", harness_version: "9.9.9", version: "9.9.9" }),
    { at: AT },
  );
  assert.equal(report.model, null);
  assert.equal(report.harnessVersion, null);
});

test("events without a run identity are dropped, never merged", () => {
  assert.equal(buildReport(hook({ session_id: "" }), { at: AT }), null);
  assert.equal(buildReport(hook({ session_id: "   " }), { at: AT }), null);
  assert.equal(buildReport({ hook_event_name: "SessionStart" }, { at: AT }), null);
  assert.equal(buildReport(null, { at: AT }), null);
  assert.equal(buildReport([], { at: AT }), null);
});

test("endpoint requires an explicit valid HTTP(S) URL and preserves subpaths", () => {
  assert.equal(endpoint(""), null);
  assert.equal(endpoint(undefined), null);
  assert.equal(
    endpoint("https://orrery.example.com/subpath"),
    "https://orrery.example.com/subpath/api/runs/hook",
  );
  assert.equal(endpoint("https://user:pass@orrery.example.com"), null);
  assert.equal(endpoint("https://orrery.example.com?token=1"), null);
  assert.equal(endpoint("ftp://orrery.example.com"), null);
});

test("the child process POSTs the mapped body with bearer auth and no stdout", async () => {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({
        method: request.method,
        url: request.url,
        auth: request.headers.authorization,
        body: JSON.parse(body),
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"runId":"run_1","accepted":true}');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  try {
    const env = cleanEnv({
      ORRERY_URL: `http://127.0.0.1:${port}`,
      ORRERY_API_KEY: "orr_ak_testsecret",
    });
    const result = await runHook(JSON.stringify(hook()), env);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.equal(received.length, 1);
    const request = received[0];
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/runs/hook");
    assert.equal(request.auth, "Bearer orr_ak_testsecret");
    assert.deepEqual(Object.keys(request.body).toSorted(), [
      "at",
      "event",
      "harnessVersion",
      "model",
      "runId",
      "runKey",
      "schema",
    ]);
    assert.equal(request.body.schema, SCHEMA);
    assert.equal(request.body.event, "run_started");
    assert.deepEqual(request.body.runKey, { harness: "devin", nativeSessionId: SESSION });
    assert.equal(request.body.model, null);
    assert.equal(request.body.harnessVersion, null);
    assert.ok(typeof request.body.at === "string");

    // With no key configured the hook makes no request but still exits cleanly.
    const keyless = await runHook(JSON.stringify(hook()), cleanEnv({ ORRERY_URL: env.ORRERY_URL }));
    assert.equal(keyless.code, 0);
    assert.equal(keyless.stdout, "");
    assert.equal(received.length, 1);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("the POST body is allowlisted: no prompt, tool input, tool output, or summary is copied", async () => {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"accepted":true}');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address();
    const result = await runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SESSION,
        prompt_id: "b71e9d40-1c2b-4f0a-9a11-2f7c5d3e8b90",
        tool_name: "exec",
        tool_input: { command: "PRIVATE_TOOL_INPUT_MARKER" },
        tool_response: { success: true, output: "PRIVATE_TOOL_RESPONSE_MARKER" },
        prompt: "PRIVATE_PROMPT_MARKER",
        summary: "PRIVATE_SUMMARY_MARKER",
        stop_hook_active: false,
        cwd: "/home/private/workspace",
      }),
      cleanEnv({ ORRERY_URL: `http://127.0.0.1:${port}`, ORRERY_API_KEY: "orr_ak_testsecret" }),
    );
    assert.equal(result.code, 0);
    assert.equal(received.length, 1);
    for (const secret of [
      "PRIVATE_TOOL_INPUT_MARKER",
      "PRIVATE_TOOL_RESPONSE_MARKER",
      "PRIVATE_PROMPT_MARKER",
      "PRIVATE_SUMMARY_MARKER",
      "/home/private",
      "orr_ak_testsecret",
    ]) {
      assert.ok(!received[0].includes(secret), `${secret} leaked into the request body`);
    }
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("an unreachable server or malformed input never blocks the harness", async () => {
  const unreachable = await runHook(
    JSON.stringify(hook()),
    cleanEnv({ ORRERY_URL: "http://127.0.0.1:1", ORRERY_AGENT_KEY: "orr_ak_testsecret" }),
  );
  assert.equal(unreachable.code, 0);
  assert.equal(unreachable.stdout, "");

  const malformed = await runHook("not json", cleanEnv({ ORRERY_AGENT_KEY: "orr_ak_testsecret" }));
  assert.equal(malformed.code, 0);
  assert.equal(malformed.stdout, "");
});

test("a 302 redirect is refused without following and exits 0", async () => {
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
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address();
    const result = await runHook(
      JSON.stringify(hook()),
      cleanEnv({ ORRERY_URL: `http://127.0.0.1:${port}`, ORRERY_API_KEY: "orr_ak_testsecret" }),
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.deepEqual(seen, ["/api/runs/hook"]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
