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
import { isAbsolute, join } from "node:path";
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
  "PRIVATE_TOOL_OUTPUT_MARKER",
  "PRIVATE_PROMPT_MARKER",
  "PRIVATE_ANSWER_MARKER",
  "PRIVATE_TEXT_MARKER",
  "PRIVATE_SUMMARY_MARKER",
  "PRIVATE_ARTIFACT_MARKER",
  "/home/private/transcript.jsonl",
  "/home/private/agent-transcript.jsonl",
];

const INTEGRATIONS = [
  {
    id: "claude-code",
    hooksPath: "hooks/hooks.json",
    groupKeys: ["hooks"],
    rootVariable: "${CLAUDE_PLUGIN_ROOT}",
    hookSchema: "nested",
    cwd: "workspace",
    startEvent: "SessionStart",
    modesEvent: "PreToolUse",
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
    hookSchema: "nested",
    cwd: "workspace",
    startEvent: "SessionStart",
    modesEvent: "PreToolUse",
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
    id: "cursor",
    hooksPath: "hooks/hooks.json",
    groupKeys: ["hooks"],
    rootVariable: "${CURSOR_PLUGIN_ROOT}",
    hookSchema: "flat",
    cwd: "workspace",
    startEvent: "sessionStart",
    modesEvent: "preToolUse",
    // Cursor fails closed on these two: invalid or empty stdout blocks the action.
    permissionEvents: ["preToolUse", "subagentStart"],
    events: {
      sessionStart: "run_started",
      sessionEnd: "run_ended",
      beforeSubmitPrompt: "run_heartbeat",
      preToolUse: "run_heartbeat",
      postToolUse: "run_heartbeat",
      postToolUseFailure: "run_heartbeat",
      stop: "run_heartbeat",
      subagentStart: "child_started",
      subagentStop: "child_ended",
    },
    payload: (event, extra) => cursorPayload(event, extra),
  },
  {
    // Devin keeps `hooks.json` at the plugin root and declares the event map at
    // the top level of the file, with no `hooks` wrapper key.
    id: "devin",
    hooksPath: "hooks.json",
    groupKeys: [],
    rootVariable: "${PLUGIN_ROOT}",
    hookSchema: "nested",
    cwd: "workspace",
    startEvent: "SessionStart",
    modesEvent: "PreToolUse",
    events: {
      SessionStart: "run_started",
      SessionEnd: "run_ended",
      UserPromptSubmit: "run_heartbeat",
      PreToolUse: "run_heartbeat",
      PostToolUse: "run_heartbeat",
      Stop: "run_heartbeat",
      PostCompaction: "run_heartbeat",
    },
    // Devin sends no model and no application version on any lifecycle payload,
    // so both must be reported as null even when the stdin carries look-alikes.
    assertReport: (sent) => {
      assert.equal(sent.model, null, "Devin reports no model");
      assert.equal(sent.harnessVersion, null, "Devin reports no harness version");
      assert.ok(!("agentId" in sent), "Devin exposes no subagent attribution");
      assert.ok(!("agentType" in sent), "Devin exposes no subagent attribution");
    },
  },
  {
    id: "gemini-cli",
    hooksPath: "hooks/hooks.json",
    groupKeys: ["hooks"],
    rootVariable: "${extensionPath}",
    hookSchema: "nested",
    cwd: "workspace",
    startEvent: "SessionStart",
    // Gemini CLI has no PreToolUse; BeforeTool is its tool-boundary event.
    modesEvent: "BeforeTool",
    events: {
      SessionStart: "run_started",
      SessionEnd: "run_ended",
      BeforeAgent: "run_heartbeat",
      BeforeTool: "run_heartbeat",
      AfterTool: "run_heartbeat",
      AfterAgent: "run_heartbeat",
      PreCompress: "run_heartbeat",
      BeforeModel: "run_heartbeat",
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
    hookSchema: "antigravity",
    cwd: "plugin-root",
    startEvent: "SessionStart",
    modesEvent: "PreToolUse",
    events: {
      SessionStart: "run_started",
      PreInvocation: "run_started",
      PostInvocation: "run_heartbeat",
      PreToolUse: "run_heartbeat",
      PostToolUse: "run_heartbeat",
      // The default payload is fully idle, which is the only run-ending Stop.
      Stop: "run_ended",
    },
    payload: (event, extra) => antigravityPayload(event, extra),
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
  let eventMap = config;
  for (const key of integration.groupKeys) eventMap = eventMap[key];
  assert.ok(
    eventMap !== null && typeof eventMap === "object" && !Array.isArray(eventMap),
    `${integration.id} ${integration.hooksPath} must declare an event map`,
  );
  const declared = [];
  for (const [event, entries] of Object.entries(eventMap)) {
    assert.ok(Array.isArray(entries) && entries.length > 0, `${integration.id} ${event} must be a non-empty array`);
    for (const entry of entries) {
      for (const command of commandsOf(integration, event, entry)) {
        const tokens = tokenize(command).map((token) =>
          integration.rootVariable === null ? token : token.replaceAll(integration.rootVariable, root));
        assert.ok(tokens.some((token) => token.endsWith("/scripts/report-hook.mjs")),
          `${integration.id} ${event} must invoke scripts/report-hook.mjs`);
        declared.push({ event, argv: tokens });
      }
    }
  }
  return declared;
}

/**
 * The command strings one declared hook entry contributes, enforcing the
 * Harness's real schema.
 *
 * Cursor's Grok Build plugin schema is flat: `event: [{ command, matcher? }]`.
 * Antigravity mixes flat handler objects for session/invocation/stop events
 * with `{ matcher, hooks: [{ type: "command", command }] }` for tool events.
 * Claude Code, Codex, Devin, and Gemini CLI nest commands in
 * `{ matcher?, hooks: [{ type: "command", command }] }`.
 */
function commandsOf(integration, event, entry) {
  assert.ok(entry !== null && typeof entry === "object" && !Array.isArray(entry),
    `${integration.id} ${event} entries must be objects`);
  if (integration.hookSchema === "flat") {
    assert.ok(!Object.hasOwn(entry, "hooks"),
      `${integration.id} ${event} must not use the nested { hooks: [...] } wrapper`);
    assert.equal(typeof entry.command, "string",
      `${integration.id} ${event} must declare a flat "command"`);
    assert.ok(!Object.hasOwn(entry, "type"),
      `${integration.id} ${event} must not declare a Claude Code "type" field`);
    return [entry.command];
  }
  if (integration.hookSchema === "antigravity") {
    const handlers = Array.isArray(entry.hooks) ? entry.hooks : [entry];
    for (const hook of handlers) {
      assert.equal(hook.type, "command", `${integration.id} ${event} must be a command hook`);
    }
    return handlers.map((hook) => hook.command);
  }
  assert.ok(Array.isArray(entry.hooks) && entry.hooks.length > 0,
    `${integration.id} ${event} must nest commands in { hooks: [...] }`);
  for (const hook of entry.hooks) {
    assert.equal(hook.type, "command", `${integration.id} ${event} must be a command hook`);
  }
  return entry.hooks.map((hook) => hook.command);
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
  return { code, stdout, stderr, cwd: directory, elapsed: Date.now() - started };
}

function hookPayload(event, extra = {}) {
  return JSON.stringify({
    hook_event_name: event,
    session_id: SESSION,
    model: "contract-model-1",
    harness_version: "9.9.9",
    cwd: "/home/private/workspace",
    transcript_path: "/home/private/transcript.jsonl",
    agent_transcript_path: "/home/private/agent-transcript.jsonl",
    tool_input: { prompt: "PRIVATE_TOOL_INPUT_MARKER" },
    tool_response: { content: "PRIVATE_TOOL_RESPONSE_MARKER" },
    tool_output: { content: "PRIVATE_TOOL_OUTPUT_MARKER" },
    prompt: "PRIVATE_PROMPT_MARKER",
    last_assistant_message: "PRIVATE_ANSWER_MARKER",
    text: "PRIVATE_TEXT_MARKER",
    summary: "PRIVATE_SUMMARY_MARKER",
    ...extra,
  });
}

/**
 * A realistic Cursor (Grok Build) Agents Window payload: camelCase event name,
 * conversation ids, `model_id` / `cursor_version`, and subagent attribution on
 * the two subagent events.
 */
function cursorPayload(event, extra = {}) {
  const subagent = event === "subagentStart" || event === "subagentStop";
  return JSON.stringify({
    hook_event_name: event,
    conversation_id: SESSION,
    generation_id: "hook-contract-generation-01",
    session_id: SESSION,
    model: "display-model",
    model_id: "contract-model-1",
    cursor_version: "9.9.9",
    workspace_roots: ["/home/private/workspace"],
    user_email: "developer@example.com",
    transcript_path: "/home/private/transcript.jsonl",
    agent_transcript_path: "/home/private/agent-transcript.jsonl",
    prompt: "PRIVATE_PROMPT_MARKER",
    text: "PRIVATE_TEXT_MARKER",
    summary: "PRIVATE_SUMMARY_MARKER",
    tool_input: { prompt: "PRIVATE_TOOL_INPUT_MARKER" },
    tool_output: { content: "PRIVATE_TOOL_OUTPUT_MARKER" },
    ...(subagent
      ? {
          parent_conversation_id: SESSION,
          subagent_id: "hook-contract-subagent-01",
          subagent_type: "explore",
          subagent_model: "contract-model-mini",
        }
      : {}),
    ...extra,
  });
}

/**
 * A camelCase payload as Antigravity sends it. `Stop` defaults to the terminal
 * case (`fullyIdle: true`); the non-idle branches are covered by dedicated tests.
 */
function antigravityPayload(event, extra = {}) {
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

/** The stdin a given Integration's harness would actually pipe to its hook. */
function payloadFor(integration, event, extra = {}) {
  const build = integration.payload ?? ((name, overrides) => hookPayload(name, overrides));
  return build(event, extra);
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
          stdin: payloadFor(integration, hook.event),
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
        integration.assertReport?.(sent, hook.event);
      }
    });

  test(`${integration.id} hook authenticates from config.json when no ORRERY_* variable is set`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, received } = await startOrrery(t);
      const { configFile } = await configFixture(t, baseUrl);
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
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
    const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
    const result = await runHookCommand(t, hook.argv, {
      cwd: hookCwd(integration),
      stdin: payloadFor(integration, integration.startEvent),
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
    const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
    const result = await runHookCommand(t, hook.argv, {
      cwd: hookCwd(integration),
      stdin: payloadFor(integration, integration.startEvent),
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
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      for (const env of [
        { ORRERY_URL: baseUrl },
        { ORRERY_API_KEY: ENV_KEY },
        { ORRERY_AGENT_KEY: ENV_KEY },
        { ORRERY_API_KEY_FILE: envKeyFile },
        { ORRERY_AGENT_KEY_FILE: envKeyFile },
      ]) {
        const result = await runHookCommand(t, hook.argv, {
          cwd: hookCwd(integration),
          stdin: payloadFor(integration, integration.startEvent),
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
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
        env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
      });
      assert.equal(result.code, 0);
      assert.equal(result.stdout, STDOUT_TEXT[declaredStdoutMode(hook.argv)]);
      assert.equal(result.stderr, "");
      assert.equal(received.length, 0);
    });

  test(`${integration.id} hook fails open on HTTP errors, unreachable Orrery, and timeouts`,
    { timeout: 20_000 }, async (t) => {
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      const expected = STDOUT_TEXT[declaredStdoutMode(hook.argv)];

      const failing = await startOrrery(t, (request, response) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end('{"error":"boom"}');
      });
      const errored = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
        env: { ORRERY_URL: failing.baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(errored.code, 0);
      assert.equal(errored.stdout, expected);

      const unreachable = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
        env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
      });
      assert.equal(unreachable.code, 0);
      assert.equal(unreachable.stdout, expected);

      // A server that accepts the connection but never answers must not stall the session.
      const stalled = await startOrrery(t, () => {});
      const timedOut = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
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
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      const result = await runHookCommand(t, hook.argv, {
        cwd: hookCwd(integration),
        stdin: payloadFor(integration, integration.startEvent),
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
      const [hook] = hooks.filter((entry) => entry.event === integration.startEvent);
      // 2 MiB of an otherwise valid payload: the strict cap truncates it, so the
      // JSON is malformed and nothing is reported. The session still proceeds.
      const oversized = payloadFor(integration, integration.startEvent, {
        padding: "A".repeat(2 * 1024 * 1024),
      });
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
      const [hook] = hooks.filter((entry) => entry.event === integration.modesEvent);
      for (const mode of Object.keys(STDOUT_TEXT)) {
        const argv = hook.argv.filter((token) => !token.startsWith("--stdout="));
        argv.push(`--stdout=${mode}`);
        for (const stdin of [
          "",
          "{not json",
          "[]",
          "null",
          payloadFor(integration, integration.modesEvent),
        ]) {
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

test("an unknown stdout mode falls back to writing nothing", { timeout: 10_000 }, async (t) => {
  const root = harnessRoot("claude-code");
  const result = await runHookCommand(t, [
    "node", join(root, "scripts", "report-hook.mjs"), "--stdout=not-a-mode",
  ], { stdin: hookPayload("Stop"), env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY } });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
});

// --- Cursor (Grok Build) fail-closed and workspace-root specifics -----------

const cursorIntegration = INTEGRATIONS.find((entry) => entry.id === "cursor");
const cursorHooks = await declaredHooks(cursorIntegration);

test("cursor hooks.json uses Cursor's flat plugin schema, not the nested Claude Code wrapper",
  { timeout: 10_000 }, async () => {
    const root = harnessRoot("cursor");
    const config = JSON.parse(await readFile(join(root, "hooks", "hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(config), ["hooks"], "Cursor hook config declares only a hooks object");
    for (const [event, entries] of Object.entries(config.hooks)) {
      assert.ok(Array.isArray(entries) && entries.length > 0, `${event} must be a non-empty array`);
      for (const entry of entries) {
        assert.equal(typeof entry.command, "string", `${event} must be a flat command entry`);
        assert.ok(!Object.hasOwn(entry, "hooks"), `${event} must not nest commands in a { hooks } wrapper`);
        assert.ok(!Object.hasOwn(entry, "type"), `${event} must not declare a Claude Code "type" field`);
      }
    }
  });

test("cursor permission hooks always emit {\"permission\":\"allow\"}, even on empty or malformed stdin",
  { timeout: 20_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "orrery-cursor-permission-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const event of cursorIntegration.permissionEvents) {
      const [hook] = cursorHooks.filter((entry) => entry.event === event);
      assert.ok(hook, `${event} must be declared in hooks.json`);
      assert.equal(declaredStdoutMode(hook.argv), "permission-allow",
        `${event} must declare the allow mode, because Cursor fails closed on it`);
      for (const stdin of ["", "{not json", "[]", "null", payloadFor(cursorIntegration, event)]) {
        // Unconfigured on purpose: the allow JSON must not depend on delivery.
        const result = await runHookCommand(t, hook.argv, {
          stdin,
          env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
        });
        assert.equal(result.code, 0, `${event} ${JSON.stringify(stdin)}`);
        assert.equal(result.stdout, '{"permission":"allow"}\n', `${event} ${JSON.stringify(stdin)}`);
        assert.equal(result.stderr, "");
      }
    }
  });

test("cursor observational hooks emit {} and never block", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orrery-cursor-observational-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const hook of cursorHooks.filter((entry) => !cursorIntegration.permissionEvents.includes(entry.event))) {
    assert.equal(declaredStdoutMode(hook.argv), "empty-json", `${hook.event} stdout mode`);
    const result = await runHookCommand(t, hook.argv, {
      stdin: payloadFor(cursorIntegration, hook.event),
      env: { ORRERY_CONFIG_FILE: join(dir, "config.json") },
    });
    assert.equal(result.code, 0, hook.event);
    assert.equal(result.stdout, "{}\n", hook.event);
    assert.equal(result.stderr, "");
  }
});

test("cursor stop and subagentStop resolve their script from the workspace root",
  { timeout: 20_000 }, async (t) => {
    const root = harnessRoot("cursor");
    for (const event of ["stop", "subagentStop"]) {
      const [hook] = cursorHooks.filter((entry) => entry.event === event);
      assert.ok(hook, `${event} must be declared in hooks.json`);
      // Cursor runs these two from the workspace root instead of the plugin root,
      // so a relative `./scripts/...` invocation would not resolve.
      const script = hook.argv.find((token) => token.endsWith("/scripts/report-hook.mjs"));
      assert.ok(isAbsolute(script), `${event} must invoke an absolute script path`);
      assert.ok(script.startsWith(root), `${event} must resolve through ${cursorIntegration.rootVariable}`);

      const { baseUrl, received } = await startOrrery(t);
      const result = await runHookCommand(t, hook.argv, {
        stdin: payloadFor(cursorIntegration, event),
        env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.notEqual(result.cwd, root, `${event} must be exercised outside the Integration root`);
      assert.equal(result.code, 0, `${event} (stderr: ${result.stderr})`);
      assert.equal(result.stdout, "{}\n", `${event} stdout contract`);
      assert.equal(received.length, 1, `${event} must report from the workspace root`);
      assert.equal(assertPrivacy(received[0].body).event, cursorIntegration.events[event]);
    }
  });

test("cursor subagent correlation is guarded on subagent_id so no child row is orphaned",
  { timeout: 30_000 }, async (t) => {
    for (const [event, guarded, fallback] of [
      ["subagentStart", "child_started", "run_heartbeat"],
      ["subagentStop", "child_ended", "run_heartbeat"],
    ]) {
      const [hook] = cursorHooks.filter((entry) => entry.event === event);
      assert.ok(hook, `${event} must be declared in hooks.json`);

      const correlated = await startOrrery(t);
      const withId = await runHookCommand(t, hook.argv, {
        stdin: payloadFor(cursorIntegration, event),
        env: { ORRERY_URL: correlated.baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(withId.code, 0, event);
      const sent = assertPrivacy(correlated.received[0].body);
      assert.equal(sent.event, guarded, event);
      assert.deepEqual(sent.runKey, { harness: "cursor", nativeSessionId: SESSION });
      assert.equal(sent.agentId, "hook-contract-subagent-01");
      assert.equal(sent.agentType, "explore");
      assert.ok(!("child" in sent), "the report carries only orrery.run.hook.v1 fields");

      // Cursor's documented subagentStop payload omits subagent_id. An anonymous
      // child_ended would insert a duplicate ended row and leave the started
      // child row active forever, so the event must degrade to a heartbeat.
      for (const subagentId of [undefined, null, "", "   "]) {
        const anonymous = await startOrrery(t);
        const withoutId = await runHookCommand(t, hook.argv, {
          stdin: payloadFor(cursorIntegration, event, { subagent_id: subagentId }),
          env: { ORRERY_URL: anonymous.baseUrl, ORRERY_API_KEY: ENV_KEY },
        });
        assert.equal(withoutId.code, 0, `${event} ${JSON.stringify(subagentId)}`);
        const degraded = assertPrivacy(anonymous.received[0].body);
        assert.equal(degraded.event, fallback, `${event} subagent_id=${JSON.stringify(subagentId)}`);
        assert.ok(!("agentId" in degraded), `${event} must not report an anonymous agentId`);
        assert.deepEqual(degraded.runKey, { harness: "cursor", nativeSessionId: SESSION });
      }
    }
  });

// --- Gemini CLI: extension environment sanitization and model attribution ---

const GEMINI = INTEGRATIONS.find((integration) => integration.id === "gemini-cli");
const geminiHooks = await declaredHooks(GEMINI);

/** Variables Gemini CLI always hands an extension process. */
const EXTENSION_SAFE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TMPDIR"];

/**
 * Names Gemini CLI's hook sanitizer redacts from a subprocess environment. It is
 * the CLI's own `sanitizeEnvironment()` pattern list, applied to `process.env`
 * before every hook runs.
 */
const HOOK_REDACTED_NAMES = /TOKEN|SECRET|PASSWD|PASSWORD|KEY|AUTH|CREDENTIAL|CREDS|PRIVATE|CERT/;

/**
 * The environment Gemini CLI hands a hook subprocess: its own environment after
 * the pattern-based sanitizer, plus the extension's declared `settings`
 * variables, which the manifest allowlists past that sanitizer.
 */
async function geminiExtensionEnv(env) {
  const manifest = JSON.parse(
    await readFile(join(harnessRoot("gemini-cli"), "gemini-extension.json"), "utf8"),
  );
  const declared = new Set(manifest.settings.map((setting) => setting.envVar.toUpperCase()));
  const resolved = { ...env };
  for (const name of EXTENSION_SAFE_ENV_VARS) {
    if (resolved[name] === undefined && process.env[name] !== undefined) {
      resolved[name] = process.env[name];
    }
  }
  const filtered = {};
  for (const [name, value] of Object.entries(resolved)) {
    const upper = name.toUpperCase();
    if (HOOK_REDACTED_NAMES.test(upper) && !declared.has(upper)) continue;
    filtered[name] = value;
  }
  return filtered;
}

/** A `config.json` discoverable through `$XDG_CONFIG_HOME/orrery/config.json`. */
async function xdgConfigFixture(t, baseUrl) {
  const dir = await mkdtemp(join(tmpdir(), "orrery-hook-xdg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configDir = join(dir, "orrery");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "agent.key"), `${DISK_KEY}\n`, { mode: 0o600 });
  await writeFile(join(configDir, "config.json"), JSON.stringify({
    version: 1,
    url: baseUrl,
    apiKeyFile: "agent.key",
  }));
  return { xdgConfigHome: dir };
}

test("Gemini CLI hooks report every lifecycle event under an env-stripped extension environment",
  { timeout: 30_000 }, async (t) => {
    for (const hook of geminiHooks) {
      const { baseUrl, received } = await startOrrery(t);
      const result = await runHookCommand(t, hook.argv, {
        stdin: hookPayload(hook.event),
        env: await geminiExtensionEnv({
          ORRERY_URL: baseUrl,
          ORRERY_API_KEY: ENV_KEY,
          ORRERY_CONFIG_FILE: "/nonexistent/orrery/config.json",
        }),
      });
      assert.equal(result.code, 0, hook.event);
      assert.equal(result.stdout, "{}\n", `${hook.event} stdout contract`);
      assert.equal(result.stderr, "", `${hook.event} must stay silent`);
      assert.equal(received.length, 1, `${hook.event} must report exactly once`);
      assert.equal(received[0].headers.authorization, `Bearer ${ENV_KEY}`);
      assert.equal(assertPrivacy(received[0].body).event, GEMINI.events[hook.event], hook.event);
    }
  });

test("Gemini CLI hooks never receive an ORRERY_AGENT_KEY the settings array does not allowlist",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, received } = await startOrrery(t);
    const [hook] = geminiHooks.filter((entry) => entry.event === "SessionStart");

    const result = await runHookCommand(t, hook.argv, {
      stdin: hookPayload("SessionStart"),
      env: await geminiExtensionEnv({ ORRERY_URL: baseUrl, ORRERY_AGENT_KEY: ENV_KEY }),
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(result.stderr, "");
    assert.equal(received.length, 0, "the undeclared ORRERY_AGENT_KEY alias must never reach a hook");
  });

test("Gemini CLI hooks authenticate from config.json under an env-stripped extension environment",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, received } = await startOrrery(t);
    const { configFile } = await configFixture(t, baseUrl);
    const [hook] = geminiHooks.filter((entry) => entry.event === "SessionStart");

    const result = await runHookCommand(t, hook.argv, {
      stdin: hookPayload("SessionStart"),
      env: await geminiExtensionEnv({ ORRERY_CONFIG_FILE: configFile }),
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(result.stderr, "");
    assert.equal(received.length, 1);
    assert.equal(received[0].headers.authorization, `Bearer ${DISK_KEY}`);
    const sent = assertPrivacy(received[0].body);
    assert.equal(sent.event, "run_started");
    assert.deepEqual(sent.runKey, { harness: "gemini-cli", nativeSessionId: SESSION });
  });

test("Gemini CLI hooks discover config.json through a non-secret XDG_CONFIG_HOME",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, received } = await startOrrery(t);
    const { xdgConfigHome } = await xdgConfigFixture(t, baseUrl);
    const [hook] = geminiHooks.filter((entry) => entry.event === "SessionStart");

    const result = await runHookCommand(t, hook.argv, {
      stdin: hookPayload("SessionStart"),
      env: await geminiExtensionEnv({ XDG_CONFIG_HOME: xdgConfigHome }),
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(received.length, 1);
    assert.equal(received[0].headers.authorization, `Bearer ${DISK_KEY}`);
  });

test("Gemini CLI BeforeModel reports llm_request.model and nothing else from the request",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, received } = await startOrrery(t);
    const [hook] = geminiHooks.filter((entry) => entry.event === "BeforeModel");

    const result = await runHookCommand(t, hook.argv, {
      stdin: JSON.stringify({
        hook_event_name: "BeforeModel",
        session_id: SESSION,
        transcript_path: "/home/private/transcript.jsonl",
        cwd: "/home/private/workspace",
        llm_request: {
          model: "gemini-3-pro-preview",
          messages: [
            { role: "user", content: "PRIVATE_PROMPT_MARKER" },
            { role: "model", content: "PRIVATE_ANSWER_MARKER" },
          ],
          config: { temperature: 0.2 },
        },
      }),
      env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "{}\n");
    assert.equal(received.length, 1);
    const sent = assertPrivacy(received[0].body);
    assert.equal(sent.event, "run_heartbeat");
    assert.equal(sent.model, "gemini-3-pro-preview");
    assert.equal(sent.harnessVersion, null);
    assert.deepEqual(sent.runKey, { harness: "gemini-cli", nativeSessionId: SESSION });
  });

test("Gemini CLI hooks other than BeforeModel never invent a model or a harness version",
  { timeout: 30_000 }, async (t) => {
    for (const hook of geminiHooks.filter((entry) => entry.event !== "BeforeModel")) {
      const { baseUrl, received } = await startOrrery(t);
      const result = await runHookCommand(t, hook.argv, {
        stdin: hookPayload(hook.event),
        env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(result.code, 0, hook.event);
      const sent = assertPrivacy(received[0].body);
      assert.equal(sent.model, null, `${hook.event} must not report a model`);
      assert.equal(sent.harnessVersion, null, `${hook.event} must not report a harness version`);
    }
  });

test("Gemini CLI hooks print exactly {} on malformed stdin using the declared stdout mode",
  { timeout: 30_000 }, async (t) => {
    for (const hook of geminiHooks) {
      assert.equal(declaredStdoutMode(hook.argv), "empty-json",
        `${hook.event} must declare --stdout=empty-json`);
      for (const stdin of ["", "   ", "{not json", "[]", "null"]) {
        const result = await runHookCommand(t, hook.argv, {
          stdin,
          env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
        });
        assert.equal(result.code, 0, `${hook.event} stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stdout, "{}\n", `${hook.event} stdin=${JSON.stringify(stdin)}`);
        assert.equal(result.stderr, "", `${hook.event} stdin=${JSON.stringify(stdin)}`);
      }
    }
  });

// --- Antigravity: relative paths, fail-closed PreToolUse, and turn revival ---

const ANTIGRAVITY = INTEGRATIONS.find((integration) => integration.id === "antigravity");
const antigravityHooks = await declaredHooks(ANTIGRAVITY);
const antigravityHook = (event) => {
  const [hook] = antigravityHooks.filter((entry) => entry.event === event);
  assert.ok(hook !== undefined, `antigravity must declare a ${event} hook`);
  return hook;
};

test("antigravity hook commands stay relative and resolve only from the plugin-root cwd", () => {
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
      stdin: antigravityPayload("Stop", extra),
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
        stdin: antigravityPayload(event, extra),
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
    stdin: antigravityPayload("PostToolUse"),
    env: { ORRERY_URL: baseUrl, ORRERY_API_KEY: ENV_KEY },
  });
  assert.equal(result.code, 0);
  assert.equal(received.length, 1);
  const sent = assertPrivacy(received[0].body);
  assert.deepEqual(Object.keys(sent).toSorted(), [
    "at", "event", "harnessVersion", "model", "runId", "runKey", "schema",
  ]);
  assert.equal(sent.harnessVersion, null);
  assert.equal(sent.model, "contract-model-1");
  for (const field of ["lastUserInput", "transcriptPath", "artifactDirectoryPath", "toolCall", "error"]) {
    assert.ok(!received[0].body.includes(field), `${field} must never be forwarded`);
  }
});

