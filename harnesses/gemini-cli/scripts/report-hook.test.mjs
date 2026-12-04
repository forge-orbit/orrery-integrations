// Unit tests for the Gemini CLI run-reporting hook.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReport, endpoint, mapEvent, SCHEMA } from "./report-hook.mjs";

const HOOK_PATH = fileURLToPath(new URL("./report-hook.mjs", import.meta.url));

/** The only ambient variables a subprocess test may inherit. */
const BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];

const hook = (overrides = {}) => ({
  session_id: "0f0c8f2a-2f1e-4a1a-9f6b-1c2d3e4f5a6b",
  transcript_path: "/home/private/transcript.json",
  cwd: "/tmp",
  hook_event_name: "SessionStart",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: "startup",
  ...overrides,
});

/**
 * Never inherit ambient `process.env` in subprocess tests: a developer's shell
 * exports (`ORRERY_*`, `XDG_CONFIG_HOME`, ...) must not satisfy a test by
 * accident or reach a live server. Only the minimal baseline plus explicit
 * overrides are passed.
 */
function cleanEnv(overrides = {}) {
  const env = {};
  for (const name of BASELINE_ENV_VARS) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, ...overrides };
}

function runHook(input, env, args = ["--stdout=empty-json"]) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [HOOK_PATH, ...args], { env });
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

test("session start maps to run_started with the contract run key", () => {
  const report = buildReport(hook(), { at: "2026-01-01T00:00:00.000Z" });
  assert.equal(report.schema, SCHEMA);
  assert.equal(report.event, "run_started");
  assert.deepEqual(report.runKey, {
    harness: "gemini-cli",
    nativeSessionId: "0f0c8f2a-2f1e-4a1a-9f6b-1c2d3e4f5a6b",
  });
  assert.equal(report.model, null);
  assert.equal(report.harnessVersion, null);
  assert.equal(report.at, "2026-01-01T00:00:00.000Z");
});

test("a resumed or cleared session still starts the same run, not a new one", () => {
  for (const source of ["startup", "resume", "clear"]) {
    assert.equal(mapEvent(hook({ source })), "run_started", source);
    const report = buildReport(hook({ source }));
    assert.equal(report.event, "run_started");
    assert.equal(report.runKey.nativeSessionId, "0f0c8f2a-2f1e-4a1a-9f6b-1c2d3e4f5a6b");
  }
});

test("agent, tool, model, and compression events are heartbeats; session end ends the run", () => {
  for (const name of ["BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent", "PreCompress", "BeforeModel"]) {
    assert.equal(mapEvent(hook({ hook_event_name: name })), "run_heartbeat", name);
  }
  assert.equal(mapEvent(hook({ hook_event_name: "SessionEnd" })), "run_ended");
  const ended = buildReport(hook({ hook_event_name: "SessionEnd", reason: "exit" }));
  assert.equal(ended.event, "run_ended");
  assert.ok(!("agentId" in ended), "Gemini CLI has no subagent attribution");
  assert.ok(!("agentType" in ended), "Gemini CLI has no subagent attribution");
});

test("the streaming-chunk AfterModel event is never mapped", () => {
  assert.equal(mapEvent(hook({ hook_event_name: "AfterModel" })), null);
  assert.equal(buildReport(hook({ hook_event_name: "AfterModel" })), null);
  assert.equal(mapEvent(hook({ hook_event_name: "BeforeToolSelection" })), null);
  assert.equal(mapEvent(hook({ hook_event_name: "Notification" })), null);
});

test("only BeforeModel reports a model, and only from llm_request.model", () => {
  const beforeModel = buildReport(hook({
    hook_event_name: "BeforeModel",
    llm_request: {
      model: "gemini-3-pro-preview",
      messages: [{ role: "user", content: "PRIVATE_PROMPT_MARKER" }],
      config: { temperature: 0.2 },
    },
  }));
  assert.equal(beforeModel.event, "run_heartbeat");
  assert.equal(beforeModel.model, "gemini-3-pro-preview");

  // Every other event reports null, even when a top-level model field exists.
  for (const name of ["SessionStart", "SessionEnd", "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent", "PreCompress"]) {
    const report = buildReport(hook({ hook_event_name: name, model: "gemini-3-pro-preview" }));
    assert.equal(report.model, null, name);
  }

  // A malformed or absent llm_request stays null instead of being invented.
  assert.equal(buildReport(hook({ hook_event_name: "BeforeModel" })).model, null);
  assert.equal(buildReport(hook({ hook_event_name: "BeforeModel", llm_request: null })).model, null);
  assert.equal(buildReport(hook({ hook_event_name: "BeforeModel", llm_request: {} })).model, null);
  assert.equal(
    buildReport(hook({ hook_event_name: "BeforeModel", llm_request: { model: "   " } })).model,
    null,
  );
  assert.equal(
    buildReport(hook({ hook_event_name: "BeforeModel", llm_request: { model: 42 } })).model,
    null,
  );
});

test("the report body never carries conversation content", () => {
  const report = buildReport(hook({
    hook_event_name: "BeforeModel",
    transcript_path: "/home/private/transcript.json",
    prompt: "PRIVATE_PROMPT_MARKER",
    prompt_response: "PRIVATE_ANSWER_MARKER",
    tool_input: { prompt: "PRIVATE_TOOL_INPUT_MARKER" },
    tool_response: { content: "PRIVATE_TOOL_RESPONSE_MARKER" },
    llm_request: { model: "gemini-3-pro-preview", messages: [{ content: "PRIVATE_PROMPT_MARKER" }] },
  }));
  const body = JSON.stringify(report);
  assert.deepEqual(Object.keys(report).toSorted(), ["at", "event", "harnessVersion", "model", "runKey", "schema"]);
  for (const marker of [
    "PRIVATE_PROMPT_MARKER",
    "PRIVATE_ANSWER_MARKER",
    "PRIVATE_TOOL_INPUT_MARKER",
    "PRIVATE_TOOL_RESPONSE_MARKER",
    "/home/private/transcript.json",
  ]) {
    assert.ok(!body.includes(marker), `${marker} leaked into the report body`);
  }
});

test("events without a run identity are dropped, never merged", () => {
  assert.equal(mapEvent(hook({ hook_event_name: "Unknown" })), null);
  assert.equal(buildReport(hook({ hook_event_name: "Unknown" })), null);
  assert.equal(buildReport(hook({ session_id: "" })), null);
  assert.equal(buildReport(hook({ session_id: "   " })), null);
  assert.equal(buildReport(null), null);
  assert.equal(buildReport([]), null);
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

test("the child process POSTs the mapped body with bearer auth and prints only {}", async () => {
  const received = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(body),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"runId":"run_1","accepted":true}');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  try {
    const env = cleanEnv({
      ORRERY_URL: `http://127.0.0.1:${port}`,
      ORRERY_API_KEY: "orr_ak_testsecret",
    });
    const payload = hook({
      hook_event_name: "BeforeModel",
      llm_request: { model: "gemini-3-pro-preview", messages: [{ content: "PRIVATE_PROMPT_MARKER" }] },
    });
    const result = await runHook(JSON.stringify(payload), env);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(result.stderr, "");
    assert.equal(received.length, 1);
    const request = received[0];
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/runs/hook");
    assert.equal(request.auth, "Bearer orr_ak_testsecret");
    assert.equal(request.body.schema, SCHEMA);
    assert.equal(request.body.event, "run_heartbeat");
    assert.deepEqual(request.body.runKey, {
      harness: "gemini-cli",
      nativeSessionId: "0f0c8f2a-2f1e-4a1a-9f6b-1c2d3e4f5a6b",
    });
    assert.equal(request.body.model, "gemini-3-pro-preview");
    assert.equal(request.body.harnessVersion, null);
    assert.ok(typeof request.body.at === "string");
    assert.ok(!JSON.stringify(request.body).includes("PRIVATE_PROMPT_MARKER"));

    // With no key configured the hook makes no request but still prints clean JSON.
    const keyless = await runHook(JSON.stringify(payload), cleanEnv({ ORRERY_URL: env.ORRERY_URL }));
    assert.equal(keyless.code, 0);
    assert.equal(keyless.stdout, "{}\n");
    assert.equal(received.length, 1);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("malformed stdin, an unreachable server, and a missing stdout mode never break the contract", async () => {
  const configured = cleanEnv({ ORRERY_URL: "http://127.0.0.1:1", ORRERY_AGENT_KEY: "orr_ak_testsecret" });

  for (const stdin of ["", "not json", "[]", "null", "{not json"]) {
    const result = await runHook(stdin, configured);
    assert.equal(result.code, 0, JSON.stringify(stdin));
    assert.equal(result.stdout, "{}\n", JSON.stringify(stdin));
    assert.equal(result.stderr, "", JSON.stringify(stdin));
  }

  const unreachable = await runHook(JSON.stringify(hook()), configured);
  assert.equal(unreachable.code, 0);
  assert.equal(unreachable.stdout, "{}\n");
  assert.equal(unreachable.stderr, "");

  // The stdout mode is declared by hooks.json; without it the hook stays silent.
  const silent = await runHook(JSON.stringify(hook()), configured, []);
  assert.equal(silent.code, 0);
  assert.equal(silent.stdout, "");
});
