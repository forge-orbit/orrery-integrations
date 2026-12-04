// Unit tests for the Cursor (Grok Build) run-reporting hook.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReport, endpoint, mapEvent, postReport, redact, SCHEMA } from "./report-hook.mjs";

const HOOK_PATH = fileURLToPath(new URL("./report-hook.mjs", import.meta.url));

const hook = (overrides = {}) => ({
  hook_event_name: "sessionStart",
  conversation_id: "conv-01",
  session_id: "sess-01",
  model: "display-model",
  model_id: "grok-code-fast-1",
  cursor_version: "1.7.0",
  workspace_roots: ["/home/private/workspace"],
  transcript_path: "/home/private/transcript.jsonl",
  prompt: "PRIVATE_PROMPT_MARKER",
  ...overrides,
});

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ORRERY_") || key === "CURSOR_VERSION") delete env[key];
  }
  return { ...env, ...overrides };
}

function runHook(input, env, args = []) {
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
  const report = buildReport(hook());
  assert.equal(report.schema, SCHEMA);
  assert.equal(report.event, "run_started");
  assert.deepEqual(report.runKey, { harness: "cursor", nativeSessionId: "conv-01" });
  assert.equal(report.model, "grok-code-fast-1");
  assert.equal(report.harnessVersion, "1.7.0");
  assert.ok(!Number.isNaN(Date.parse(report.at)));
});

test("the parent conversation wins over conversation_id and session_id", () => {
  const report = buildReport(hook({ parent_conversation_id: "parent-01" }));
  assert.equal(report.runKey.nativeSessionId, "parent-01");
  assert.equal(buildReport(hook({ conversation_id: undefined })).runKey.nativeSessionId, "sess-01");
});

test("model falls back to the display name only when model_id is absent", () => {
  const bare = hook();
  delete bare.model_id;
  assert.equal(buildReport(bare).model, "display-model");
  const blank = hook({ model_id: "   " });
  assert.equal(buildReport(blank).model, "display-model");
});

test("prompt, tool, and stop events are heartbeats; session end ends the run", () => {
  for (const name of ["beforeSubmitPrompt", "preToolUse", "postToolUse", "postToolUseFailure", "stop"]) {
    assert.equal(mapEvent(hook({ hook_event_name: name })), "run_heartbeat", name);
  }
  assert.equal(mapEvent(hook({ hook_event_name: "sessionEnd" })), "run_ended");
  const ended = buildReport(hook({ hook_event_name: "sessionEnd" }));
  assert.equal(ended.event, "run_ended");
  assert.ok(!("agentId" in ended));
  assert.ok(!("child" in ended));
});

test("a subagent start correlates on the parent conversation and carries child attribution", () => {
  const started = buildReport(hook({
    hook_event_name: "subagentStart",
    parent_conversation_id: "parent-01",
    subagent_id: "sub-01",
    subagent_type: "explore",
    subagent_model: "grok-code-mini",
  }));
  assert.equal(started.event, "child_started");
  assert.deepEqual(started.runKey, { harness: "cursor", nativeSessionId: "parent-01" });
  assert.equal(started.agentId, "sub-01");
  assert.equal(started.agentType, "explore");
  assert.deepEqual(started.child, { model: "grok-code-mini" });

  const stopped = buildReport(hook({
    hook_event_name: "subagentStop",
    parent_conversation_id: "parent-01",
    subagent_id: "sub-01",
    subagent_type: "explore",
  }));
  assert.equal(stopped.event, "child_ended");
  assert.equal(stopped.agentId, "sub-01");
  assert.equal(stopped.agentType, "explore");
  assert.ok(!("child" in stopped), "child.model is only reported when subagent_model is present");
});

test("a subagent event without subagent_id degrades to a heartbeat on the parent run", () => {
  for (const name of ["subagentStart", "subagentStop"]) {
    for (const subagentId of [undefined, null, "", "   "]) {
      const report = buildReport(hook({
        hook_event_name: name,
        parent_conversation_id: "parent-01",
        subagent_id: subagentId,
        subagent_type: "explore",
      }));
      assert.equal(report.event, "run_heartbeat", `${name} subagent_id=${JSON.stringify(subagentId)}`);
      assert.ok(!("agentId" in report), "an anonymous child_ended would orphan the started child row");
      assert.ok(!("child" in report));
    }
  }
});

test("a subagent never correlates on session_id", () => {
  const report = buildReport(hook({
    hook_event_name: "subagentStart",
    conversation_id: undefined,
    subagent_id: "sub-01",
  }));
  assert.equal(report, null);
});

test("missing model and version stay null instead of being invented", () => {
  const bare = hook();
  delete bare.model;
  delete bare.model_id;
  delete bare.cursor_version;
  const report = buildReport(bare);
  assert.equal(report.model, null);
  assert.equal(report.harnessVersion, null);
});

test("events without a run identity are dropped, never merged", () => {
  assert.equal(mapEvent(hook({ hook_event_name: "beforeShellExecution" })), null);
  assert.equal(buildReport(hook({ hook_event_name: "beforeShellExecution" })), null);
  assert.equal(buildReport(hook({ conversation_id: "", session_id: "" })), null);
  assert.equal(buildReport(null), null);
  assert.equal(buildReport([]), null);
  assert.equal(buildReport("sessionStart"), null);
});

test("only allowlisted metadata reaches the report", () => {
  const report = buildReport(hook({
    prompt: "PRIVATE_PROMPT_MARKER",
    transcript_path: "/home/private/transcript.jsonl",
    tool_input: { command: "PRIVATE_TOOL_INPUT_MARKER" },
    tool_output: "PRIVATE_TOOL_OUTPUT_MARKER",
    agent_transcript_path: "/home/private/agent-transcript.jsonl",
    text: "PRIVATE_TEXT_MARKER",
    summary: "PRIVATE_SUMMARY_MARKER",
  }));
  assert.deepEqual(Object.keys(report).toSorted(), ["at", "event", "harnessVersion", "model", "runKey", "schema"]);
  const serialized = JSON.stringify(report);
  for (const marker of [
    "PRIVATE_PROMPT_MARKER",
    "PRIVATE_TOOL_INPUT_MARKER",
    "PRIVATE_TOOL_OUTPUT_MARKER",
    "PRIVATE_TEXT_MARKER",
    "PRIVATE_SUMMARY_MARKER",
    "/home/private/transcript.jsonl",
    "/home/private/agent-transcript.jsonl",
  ]) {
    assert.ok(!serialized.includes(marker), `${marker} leaked into the report`);
  }
});

test("redact removes credential-shaped values from diagnostics", () => {
  assert.equal(
    redact("Authorization: Bearer orr_ak_abc123XYZ_-99"),
    "Authorization: Bearer <redacted>",
  );
  assert.equal(redact("key=orr_ak_abc123XYZ_-99"), "key=orr_ak_<redacted>");
  assert.equal(redact("token sk-abcdefgh1234"), "token <redacted>");
  assert.equal(redact('Authorization: "secret-value"'), 'Authorization: "<redacted>"');
});

test("the child process POSTs the mapped body with bearer auth and the declared stdout contract", async () => {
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
    const result = await runHook(JSON.stringify(hook()), env, ["--stdout=empty-json"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(received.length, 1);
    const request = received[0];
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/runs/hook");
    assert.equal(request.auth, "Bearer orr_ak_testsecret");
    assert.equal(request.body.schema, SCHEMA);
    assert.equal(request.body.event, "run_started");
    assert.deepEqual(request.body.runKey, { harness: "cursor", nativeSessionId: "conv-01" });
    assert.equal(request.body.model, "grok-code-fast-1");
    assert.equal(request.body.harnessVersion, "1.7.0");
    assert.ok(typeof request.body.at === "string");

    // With no key configured the hook makes no request but still exits cleanly.
    const keyless = await runHook(JSON.stringify(hook()), cleanEnv({ ORRERY_URL: env.ORRERY_URL }),
      ["--stdout=empty-json"]);
    assert.equal(keyless.code, 0);
    assert.equal(keyless.stdout, "{}\n");
    assert.equal(received.length, 1);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("a permission hook always emits allow JSON, even on empty or malformed stdin", async () => {
  const env = cleanEnv({ ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: "orr_ak_testsecret" });
  for (const event of ["preToolUse", "subagentStart"]) {
    for (const stdin of ["", "{not json", "[]", "null", JSON.stringify(hook({ hook_event_name: event }))]) {
      const result = await runHook(stdin, env, ["--stdout=permission-allow"]);
      assert.equal(result.code, 0, `${event} ${JSON.stringify(stdin)}`);
      assert.equal(result.stdout, '{"permission":"allow"}\n', `${event} ${JSON.stringify(stdin)}`);
      assert.equal(result.stderr, "");
    }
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

test("unset ORRERY_URL never leaks an API key to an implicit localhost default", async () => {
  const origFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  const savedUrl = process.env.ORRERY_URL;
  delete process.env.ORRERY_URL;
  try {
    const ok = await postReport(buildReport(hook()), { key: "orr_ak_live_secret" });
    assert.equal(ok, false);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = origFetch;
    if (savedUrl !== undefined) process.env.ORRERY_URL = savedUrl;
  }
});

test("a 302 redirect is refused without following and exits 0", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    if (req.url === "/api/runs/hook") {
      res.writeHead(302, { location: "/redirected" });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address();
    const result = await runHook(
      JSON.stringify(hook()),
      cleanEnv({ ORRERY_URL: `http://127.0.0.1:${port}`, ORRERY_API_KEY: "orr_ak_testsecret" }),
      ["--stdout=empty-json"],
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.deepEqual(seen, ["/api/runs/hook"]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
