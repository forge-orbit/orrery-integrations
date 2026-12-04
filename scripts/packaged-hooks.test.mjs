// Seam 2: manifest-driven packaged hook subprocess contract.
//
// Reads each Bridge Integration's real `hooks/hooks.json`, expands its own
// path variable, and spawns the real command in a workspace working directory
// (never the Integration root) against a loopback mock Orrery server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ENV_KEY = "orr_ak_hook_env_key_do_not_leak";
const DISK_KEY = "orr_ak_hook_disk_key_do_not_leak";
const SESSION = "hook-contract-session-01";

/** Fields a harness may legitimately send; nothing else may reach Orrery. */
const ALLOWED_BODY_KEYS = new Set([
  "schema", "event", "runKey", "runId", "model", "harnessVersion", "agentId", "agentType", "at",
]);
const ALLOWED_RUN_KEY_KEYS = new Set(["harness", "nativeSessionId"]);

/** Sensitive harness fields that must never be read, logged, or transmitted. */
const FORBIDDEN_MARKERS = [
  "PRIVATE_TRANSCRIPT_MARKER",
  "PRIVATE_TOOL_INPUT_MARKER",
  "PRIVATE_TOOL_RESPONSE_MARKER",
  "PRIVATE_PROMPT_MARKER",
  "PRIVATE_ANSWER_MARKER",
  "PRIVATE_ARTIFACT_MARKER",
  "/home/private/transcript.jsonl",
];

/** A snake_case payload as Claude Code and Codex send it. */
function snakeCasePayload(event, extra = {}) {
  return JSON.stringify({
    hook_event_name: event,
    session_id: SESSION,
    model: "contract-model-1",
    harness_version: "9.9.9",
    cwd: "/home/private/workspace",
    transcript_path: "/home/private/transcript.jsonl",
    tool_input: { prompt: "PRIVATE_TOOL_INPUT_MARKER" },
    tool_response: { content: "PRIVATE_TOOL_RESPONSE_MARKER" },
    prompt: "PRIVATE_PROMPT_MARKER",
    last_assistant_message: "PRIVATE_ANSWER_MARKER",
    ...extra,
  });
}

/**
 * A camelCase payload as Antigravity sends it. `Stop` defaults to the terminal
 * case (`fullyIdle: true`); the non-idle branches are covered by dedicated tests.
 */
function camelCasePayload(event, extra = {}) {
  return JSON.stringify({
    hookEventName: event,
    conversationId: SESSION,
    modelName: "contract-model-1",
    cwd: "/home/private/workspace",
    workspacePaths: ["/home/private/workspace"],
    transcriptPath: "/home/private/transcript.jsonl",
    artifactDirectoryPath: "/home/private/PRIVATE_ARTIFACT_MARKER",
    lastUserInput: "PRIVATE_PROMPT_MARKER",
    stepIdx: 19,
    toolCall: { id: "toolu_01", name: "run_command", args: { CommandLine: "PRIVATE_TOOL_INPUT_MARKER" } },
    error: "PRIVATE_TOOL_RESPONSE_MARKER",
    fullyIdle: true,
    ...extra,
  });
}

const INTEGRATIONS = [
  {
    id: "claude-code",
    hooksPath: "hooks/hooks.json",
    groupKeys: ["hooks"],
    rootVariable: "${CLAUDE_PLUGIN_ROOT}",
    cwd: "workspace",
    payload: snakeCasePayload,
    events: {
      SessionStart: "run_started",
      UserPromptSubmit: "run_started",
      PreToolUse: "run_heartbeat",
      PostToolUse: "run_heartbeat",
      Stop: "run_ended",
      SubagentStop: "run_ended",
      SessionEnd: "run_ended",
    },
  },
  {
    id: "codex",
    hooksPath: "hooks/hooks.json",
    groupKeys: ["hooks"],
    rootVariable: "${PLUGIN_ROOT}",
    cwd: "workspace",
    payload: snakeCasePayload,
    events: {
      SessionStart: "run_started",
      SessionEnd: "run_ended",
      PreToolUse: "run_heartbeat",
      PostToolUse: "run_heartbeat",
      UserPromptSubmit: "run_heartbeat",
      SubagentStart: "child_started",
      SubagentStop: "child_ended",
    },
  },
  {
    id: "antigravity",
    // Antigravity reads a plugin-root `hooks.json` whose top-level keys are named
    // hook groups, runs commands with cwd = <plugin-root>, and therefore needs
    // relative script paths instead of a plugin-root path variable.
    hooksPath: "hooks.json",
    groupKeys: ["orrery"],
    rootVariable: null,
    cwd: "plugin-root",
    payload: camelCasePayload,
    events: {
      SessionStart: "run_started",
      PreInvocation: "run_started",
      PostInvocation: "run_heartbeat",
      PreToolUse: "run_heartbeat",
      PostToolUse: "run_heartbeat",
      // The default payload is fully idle, which is the only run-ending Stop.
      Stop: "run_ended",
    },
  },
];

function harnessRoot(id) {
  return fileURLToPath(new URL(`../harnesses/${id}/`, import.meta.url)).replace(/\/$/, "");
}

/** Where this harness actually runs its hook commands. */
function hookCwd(integration) {
  return integration.cwd === "plugin-root" ? harnessRoot(integration.id) : null;
}

/** Split a manifest command string into argv, honouring quotes and escapes. */
function tokenize(command) {
  const tokens = [];
  let current = "";
  let quote = null;
  let started = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote !== null) {
      if (char === "\\" && quote === '"' && index + 1 < command.length) {
        current += command[++index];
      } else if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === "\\") {
      current += command[++index] ?? "";
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) tokens.push(current);
  return tokens;
}

/** Every declared hook command in a Bridge Integration's real hook configuration. */
async function declaredHooks(integration) {
  const root = harnessRoot(integration.id);
  const config = JSON.parse(await readFile(join(root, integration.hooksPath), "utf8"));
  let groups = config;
  for (const key of integration.groupKeys) groups = groups[key];
  assert.ok(groups !== null && typeof groups === "object",
    `${integration.id} must declare a hook group at ${[...integration.groupKeys].join(".")}`);
  const declared = [];
  for (const [event, entries] of Object.entries(groups)) {
    for (const entry of entries) {
      // Antigravity wraps tool events in `{ matcher, hooks }` and leaves session,
      // invocation, and stop events as a flat handler array.
      const handlers = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const hook of handlers) {
        assert.equal(hook.type, "command", `${integration.id} ${event} must be a command hook`);
        const tokens = tokenize(hook.command).map((token) =>
          integration.rootVariable === null ? token : token.replaceAll(integration.rootVariable, root));
        assert.ok(tokens.some((token) => token.endsWith("/scripts/report-hook.mjs")),
          `${integration.id} ${event} must invoke scripts/report-hook.mjs`);
        declared.push({ event, argv: tokens });
      }
    }
  }
  return declared;
}

/** The stdout mode a manifest command declares, or `none` when it declares none. */
function declaredStdoutMode(argv) {
  const flag = argv.find((token) => token.startsWith("--stdout="));
  return flag === undefined ? "none" : flag.slice("--stdout=".length);
}

const STDOUT_TEXT = {
  none: "",
  "empty-json": "{}\n",
  "permission-allow": '{"permission":"allow"}\n',
  "decision-allow": '{"decision":"allow"}\n',
};

/** A loopback Orrery `/api/runs/hook` stand-in that records every request. */
async function startOrrery(t, respond = (request, response, body) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end('{"accepted":true}');
}) {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      received.push({ url: request.url, method: request.method, headers: request.headers, body });
      respond(request, response, body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, received };
}

/**
 * Spawn one declared hook command in the harness's real working directory: a
 * throwaway workspace for harnesses that resolve the script by path variable, or
 * the Integration root for Antigravity, whose commands are relative.
 */
async function runHookCommand(t, argv, { stdin = "", env = {}, cwd = null } = {}) {
  let directory = cwd;
  if (directory === null) {
    directory = await mkdtemp(join(tmpdir(), "orrery-hook-workspace-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
  }
  const started = Date.now();
  const child = spawn(argv[0], argv.slice(1), {
    cwd: directory,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const closed = new Promise((done) => child.on("close", done));
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
  const code = await closed;
  return { code, stdout, stderr, elapsed: Date.now() - started };
}

/** A config.json fixture whose key file lives outside the workspace cwd. */
async function configFixture(t, baseUrl, subpath = "") {
  const dir = await mkdtemp(join(tmpdir(), "orrery-hook-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "keys"), { recursive: true });
  await writeFile(join(dir, "keys", "agent.key"), `${DISK_KEY}\n`, { mode: 0o600 });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({
    version: 1,
    url: `${baseUrl}${subpath}`,
    apiKeyFile: "keys/agent.key",
  }));
  return { configFile };
}

function assertPrivacy(body) {
  const sent = JSON.parse(body);
  for (const key of Object.keys(sent)) {
    assert.ok(ALLOWED_BODY_KEYS.has(key), `unexpected body field ${key}`);
  }
  for (const key of Object.keys(sent.runKey)) {
    assert.ok(ALLOWED_RUN_KEY_KEYS.has(key), `unexpected runKey field ${key}`);
  }
  for (const marker of FORBIDDEN_MARKERS) {
    assert.ok(!body.includes(marker), `${marker} leaked into the request body`);
  }
  for (const secret of [ENV_KEY, DISK_KEY]) {
    assert.ok(!body.includes(secret), "a credential leaked into the request body");
  }
  return sent;
}

for (const integration of INTEGRATIONS) {
  const hooks = await declaredHooks(integration);

  test(`${integration.id} hooks.json declares exactly the expected lifecycle events`, () => {
    assert.deepEqual(hooks.map((hook) => hook.event).toSorted(), Object.keys(integration.events).toSorted());
  });

  test(`${integration.id} every declared hook reports the mapped orrery.run.hook.v1 payload`,
    { timeout: 30_000 }, async (t) => {
      for (const hook of hooks) {
        const { baseUrl, received } = await startOrrery(t);
        const result = await runHookCommand(t, hook.argv, {
          cwd: hookCwd(integration),
          stdin: integration.payload(hook.event),
          env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
        });
        assert.equal(result.code, 0, `${hook.event} must exit 0 (stderr: ${result.stderr})`);
        assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)],
          `${hook.event} stdout contract`);
        assert.equal(received.length, 1, `${hook.event} must report exactly once`);
        const request = received[0];
        assert.equal(request.method, "POST");
        assert.equal(request.url, "/api/runs/hook");
        assert.equal(request.headers.authorization, `Bearer ${ENV_KEY}`);
        const sent = assertPrivacy(request.body);
        assert.equal(sent.schema, "orrery.run.hook.v1");
        assert.equal(sent.event, integration.events[hook.event], hook.event);
        assert.deepEqual(sent.runKey, { harness: integration.id, nativeSessionId: SESSION });
        assert.ok(!Number.isNaN(Date.parse(sent.at)));
      }
    });

  test(`${integration.id} hook authenticates from config.json when no ORRERY_* variable is set`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, received } = await startOrrery(t);
      const { configFile } = await configFixture(t, baseUrl);
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: { ORRERY_CONFIG_FILE: configFile },
      });
      assert.equal(result.code, 0);
      assert.equal(received.length, 1);
      assert.equal(received[0].headers.authorization, `Bearer ${DISK_KEY}`);
      assert.equal(assertPrivacy(received[0].body).event, "run_started");
    });

  test(`${integration.id} hook preserves a reverse-proxied subpath`, { timeout: 10_000 }, async (t) => {
    const { baseUrl, received } = await startOrrery(t);
    const { configFile } = await configFixture(t, baseUrl, "/orrery");
    const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
    const result = await runHookCommand(t, hook.argv, {
      cwd: hookCwd(integration),
      stdin: integration.payload("SessionStart"),
      env: { ORRERY_CONFIG_FILE: configFile },
    });
    assert.equal(result.code, 0);
    assert.deepEqual(received.map((request) => request.url), ["/orrery/api/runs/hook"]);
  });

  test(`${integration.id} hook refuses a 302 redirect without following it`, { timeout: 10_000 }, async (t) => {
    const seen = [];
    const { baseUrl, received } = await startOrrery(t, (request, response) => {
      seen.push(request.url);
      response.writeHead(302, { location: "/redirected" });
      response.end();
    });
    const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
    const result = await runHookCommand(t, hook.argv, {
      cwd: hookCwd(integration),
      stdin: integration.payload("SessionStart"),
      env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)]);
    assert.deepEqual(seen, ["/api/runs/hook"], "the 302 must never be followed");
    assert.equal(received.length, 1);
  });

  test(`${integration.id} hook is a silent no-op when a partial env Credential Source is set`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, received } = await startOrrery(t);
      const { configFile } = await configFixture(t, baseUrl);
      const dir = await mkdtemp(join(tmpdir(), "orrery-hook-partial-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      // A readable env key file: the env source is still incomplete without a URL.
      const envKeyFile = join(dir, "env.agent.key");
      await writeFile(envKeyFile, `${ENV_KEY}\n`, { mode: 0o600 });
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      for (const env of [
        { ORRERY_URL: baseUrl },
        { ORRERY_API_KEY: ENV_KEY },
        { ORRERY_AGENT_KEY: ENV_KEY },
        { ORRERY_API_KEY_FILE: envKeyFile },
        { ORRERY_AGENT_KEY_FILE: envKeyFile },
      ]) {
        const result = await runHookCommand(t, hook.argv, {
          cwd: hookCwd(integration),
          stdin: integration.payload("SessionStart"),
          env: { ...env, ORRERY_CONFIG_FILE: configFile },
        });
        assert.equal(result.code, 0);
        assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)]);
      }
      assert.equal(received.length, 0, "a mixed Credential Source must never reach Orrery");
    });

  test(`${integration.id} unconfigured hook is a silent no-op that never contacts localhost`,
    { timeout: 10_000 }, async (t) => {
      const { received } = await startOrrery(t);
      const dir = await mkdtemp(join(tmpdir(), "orrery-hook-empty-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
      });
      assert.equal(result.code, 0);
      assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)]);
      assert.equal(result.stderr, "");
      assert.equal(received.length, 0);
    });

  test(`${integration.id} hook fails open on HTTP errors, unreachable Orrery, and timeouts`,
    { timeout: 20_000 }, async (t) => {
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      const expected = STDOUT_TEXT[declaredStdoutMode(hook.argv)];

      const failing = await startOrrery(t, (request, response) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end('{"error":"boom"}');
      });
      const errored = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: { ORRERY_URL: failing.baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(errored.code, 0);
      assert.equal(errored.stdout, expected);

      const unreachable = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
      });
      assert.equal(unreachable.code, 0);
      assert.equal(unreachable.stdout, expected);

      // A server that accepts the connection but never answers must not stall the session.
      const stalled = await startOrrery(t, () => {});
      const timedOut = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: { ORRERY_URL: stalled.baseUrl, ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
      });
      assert.equal(timedOut.code, 0);
      assert.equal(timedOut.stdout, expected);
      assert.ok(timedOut.elapsed < 5000, `a stalled Orrery must not block the session (${timedOut.elapsed}ms)`);
    });

  test(`${integration.id} hook never leaks a credential to stdout, stderr, or the trace file`,
    { timeout: 10_000 }, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "orrery-hook-trace-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const traceFile = join(dir, "trace.jsonl");
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: integration.payload("SessionStart"),
        env: {
          ORRERY_URL: "http://127.0.0.1:1",
          ORRERY_API_KEY: ENV_KEY,
          ORRERY_HOOK_TIMEOUT_MS: "250",
          ORRERY_HOOK_DEBUG: "1",
          ORRERY_HOOK_TRACE: traceFile,
        },
      });
      assert.equal(result.code, 0);
      const trace = await readFile(traceFile, "utf8");
      for (const sink of [result.stdout, result.stderr, trace]) {
        assert.ok(!sink.includes(ENV_KEY), "the API key leaked into a diagnostic sink");
        assert.ok(!sink.includes("do_not_leak"), "a key fragment leaked into a diagnostic sink");
      }
      for (const marker of FORBIDDEN_MARKERS) {
        assert.ok(!trace.includes(marker), `${marker} leaked into the trace file`);
      }
      const [row] = trace.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(row.event, "run_started");
      assert.equal(row.nativeSessionId, SESSION);
      assert.equal(row.accepted, false);
    });

  test(`${integration.id} hook caps stdin at 1 MiB instead of buffering a runaway payload`,
    { timeout: 20_000 }, async (t) => {
      const { baseUrl, received } = await startOrrery(t);
      const [hook] = hooks.filter((entry) => entry.event === "SessionStart");
      // 2 MiB of an otherwise valid payload: the strict cap truncates it, so the
      // JSON is malformed and nothing is reported. The session still proceeds.
      const oversized = integration.payload("SessionStart", { padding: "A".repeat(2 * 1024 * 1024) });
      assert.ok(Buffer.byteLength(oversized) > 1024 * 1024);
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: oversized,
        env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(result.code, 0);
      assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)]);
      assert.equal(result.stderr, "");
      assert.equal(received.length, 0, "a truncated payload must not be reported");
    });

  test(`${integration.id} explicit CLI stdout modes are emitted even on empty or malformed stdin`,
    { timeout: 20_000 }, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "orrery-hook-modes-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const [hook] = hooks.filter((entry) => entry.event === "PreToolUse");
      for (const mode of Object.keys(STDOUT_TEXT)) {
        const argv = hook.argv.filter((token) => !token.startsWith("--stdout="));
        argv.push(`--stdout=${mode}`);
        for (const stdin of ["", "{not json", "[]", "null", integration.payload("PreToolUse")]) {
          // Unconfigured on purpose: the stdout contract must not depend on delivery.
          const result = await runHookCommand(t, argv, {
            cwd: hookCwd(integration),
            stdin,
            env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
          });
          assert.equal(result.code, 0, `mode=${mode} stdin=${JSON.stringify(stdin)}`);
          assert.equal(result.stdout, STDOUT_TEXT[mode],
            `mode=${mode} stdin=${JSON.stringify(stdin)}`);
          assert.equal(result.stderr, "");
        }
      }
    });
}

const ANTIGRAVITY = INTEGRATIONS.find((integration) => integration.id === "antigravity");
const antigravityHooks = await declaredHooks(ANTIGRAVITY);
const antigravityHook = (event) => {
  const [hook] = antigravityHooks.filter((entry) => entry.event === event);
  assert.ok(hook !== undefined, `antigravity must declare a ${event} hook`);
  return hook;
};

test("antigravity hook commands stay relative and resolve only from the plugin-root cwd", () => {
  // Antigravity runs hook commands with cwd = <plugin-root>, so a relative path
  // is correct and ${PLUGIN_ROOT} would be wrong. Spawning from anywhere else
  // must fail, which is why the seam above pins cwd to the Integration root.
  for (const hook of antigravityHooks) {
    assert.deepEqual(hook.argv.slice(0, 2), ["node", "./scripts/report-hook.mjs"], hook.event);
    assert.ok(!hook.argv.some((token) => token.includes("PLUGIN_ROOT")), hook.event);
  }
});

test("antigravity PreToolUse answers allow JSON even when stdin is empty or malformed",
  { timeout: 20_000 }, async (t) => {
    const hook = antigravityHook("PreToolUse");
    assert.equal(declaredStdoutMode(hook.argv), "decision-allow");
    const dir = await mkdtemp(join(tmpdir(), "orrery-hook-antigravity-allow-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Unconfigured and unreachable on purpose: PreToolUse gates tool execution,
    // so its answer must never depend on delivery.
    for (const env of [
      { ORRERY_CONFIG_FILE: join(dir, "config.json") },
      { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
    ]) {
      for (const stdin of ["", "{not json", "[]", "null", "{\"hookEventName\":\"PreToolUse\"}"]) {
        const result = await runHookCommand(t, hook.argv, {
          cwd: hookCwd(ANTIGRAVITY),
          stdin,
          env,
        });
        assert.equal(result.code, 0, `stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stdout, '{"decision":"allow"}\n', `stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stderr, "");
      }
    }
  });

test("antigravity non-permission hooks answer an empty JSON object on malformed stdin",
  { timeout: 20_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "orrery-hook-antigravity-empty-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const hook of antigravityHooks) {
      if (hook.event === "PreToolUse") continue;
      assert.equal(declaredStdoutMode(hook.argv), "empty-json", hook.event);
      for (const stdin of ["", "{not json", "null"]) {
        const result = await runHookCommand(t, hook.argv, {
          cwd: hookCwd(ANTIGRAVITY),
          stdin,
          env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
        });
        assert.equal(result.code, 0, `${hook.event} stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stdout, "{}\n", `${hook.event} stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stderr, "");
      }
    }
  });

test("antigravity Stop ends the run only when the agent is fully idle", { timeout: 10_000 }, async (t) => {
  const hook = antigravityHook("Stop");
  const { baseUrl, received } = await startOrrery(t);
  for (const [extra, expected] of [
    [{ fullyIdle: true }, "run_ended"],
    [{ fullyIdle: false }, "run_heartbeat"],
    // A non-boolean or absent `fullyIdle` must never be read as idle.
    [{ fullyIdle: "true" }, "run_heartbeat"],
    [{ fullyIdle: undefined }, "run_heartbeat"],
  ]) {
    const result = await runHookCommand(t, hook.argv, {
      cwd: hookCwd(ANTIGRAVITY),
      stdin: camelCasePayload("Stop", extra),
      env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(assertPrivacy(received.at(-1).body).event, expected, JSON.stringify(extra));
  }
  assert.equal(received.length, 4);
});

test("antigravity revives an ended run on PreInvocation so turn 2 is not lost",
  { timeout: 20_000 }, async (t) => {
    // Antigravity has no SessionEnd, so a fully idle Stop ends the run. Orrery
    // never revives an explicitly ended run on a heartbeat, so the turn-start
    // hook must send run_started or every later turn would stay invisible.
    const { baseUrl, received } = await startOrrery(t);
    const env = { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY };
    const turns = [
      ["SessionStart", {}, "run_started"],
      ["PreInvocation", { invocationNum: 0 }, "run_started"],
      ["PostInvocation", { invocationNum: 0 }, "run_heartbeat"],
      ["Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, "run_ended"],
      ["PreInvocation", { invocationNum: 0 }, "run_started"],
      ["PostInvocation", { invocationNum: 0 }, "run_heartbeat"],
      ["Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: false }, "run_heartbeat"],
    ];
    for (const [event, extra] of turns) {
      const hook = antigravityHook(event);
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(ANTIGRAVITY),
        stdin: camelCasePayload(event, extra),
        env,
      });
      assert.equal(result.code, 0, `${event} must exit 0 (stderr: ${result.stderr})`);
    }
    assert.deepEqual(
      received.map((request) => assertPrivacy(request.body).event),
      turns.map(([, , expected]) => expected),
    );
    for (const request of received) {
      assert.deepEqual(JSON.parse(request.body).runKey, {
        harness: "antigravity",
        nativeSessionId: SESSION,
      });
    }
  });

test("antigravity reads only allowlisted camelCase metadata", { timeout: 10_000 }, async (t) => {
  const { baseUrl, received } = await startOrrery(t);
  const hook = antigravityHook("PostToolUse");
  const result = await runHookCommand(t, hook.argv, {
    cwd: hookCwd(ANTIGRAVITY),
    stdin: camelCasePayload("PostToolUse"),
    env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
  });
  assert.equal(result.code, 0);
  assert.equal(received.length, 1);
  const sent = assertPrivacy(received[0].body);
  assert.deepEqual(Object.keys(sent).toSorted(), [
    "at", "event", "harnessVersion", "model", "runId", "runKey", "schema",
  ]);
  // Antigravity reports no harness version, so it must stay null, never invented.
  assert.equal(sent.harnessVersion, null);
  assert.equal(sent.model, "contract-model-1");
  // `lastUserInput`, `transcriptPath`, `artifactDirectoryPath`, `toolCall.args`,
  // and `error` are never read: assertPrivacy already proves no marker leaked.
  for (const field of ["lastUserInput", "transcriptPath", "artifactDirectoryPath", "toolCall", "error"]) {
    assert.ok(!received[0].body.includes(field), `${field} must never be forwarded`);
  }
});

test("an unknown stdout mode falls back to writing nothing", { timeout: 10_000 }, async (t) => {
  const root = harnessRoot("claude-code");
  const result = await runHookCommand(t, [
    "node", join(root, "scripts", "report-hook.mjs"), "--stdout=not-a-mode",
  ], { stdin: snakeCasePayload("Stop"), env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY } });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
});
