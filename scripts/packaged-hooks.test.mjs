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
  "/home/private/transcript.jsonl",
];

const INTEGRATIONS = [
  {
    id: "claude-code",
    rootVariable: "${CLAUDE_PLUGIN_ROOT}",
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
    rootVariable: "${PLUGIN_ROOT}",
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
    id: "gemini-cli",
    rootVariable: "${extensionPath}",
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
];

function harnessRoot(id) {
  return fileURLToPath(new URL(`../harnesses/${id}/`, import.meta.url)).replace(/\/$/, "");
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

/** Every declared hook command in a Bridge Integration's real hooks.json. */
async function declaredHooks(integration) {
  const root = harnessRoot(integration.id);
  const config = JSON.parse(await readFile(join(root, "hooks", "hooks.json"), "utf8"));
  const declared = [];
  for (const [event, groups] of Object.entries(config.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.equal(hook.type, "command", `${integration.id} ${event} must be a command hook`);
        const tokens = tokenize(hook.command).map((token) =>
          token.replaceAll(integration.rootVariable, root));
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

/** Spawn one declared hook command in a workspace directory, never the Integration root. */
async function runHookCommand(t, argv, { stdin = "", env = {} } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "orrery-hook-workspace-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const started = Date.now();
  const child = spawn(argv[0], argv.slice(1), {
    cwd: workspace,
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

function hookPayload(event, extra = {}) {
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
          stdin: hookPayload(hook.event),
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
        stdin: hookPayload("SessionStart"),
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
      stdin: hookPayload("SessionStart"),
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
      stdin: hookPayload("SessionStart"),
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
          stdin: hookPayload("SessionStart"),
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
        stdin: hookPayload("SessionStart"),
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
        stdin: hookPayload("SessionStart"),
        env: { ORRERY_URL: failing.baseUrl, ORRERY_API_KEY: ENV_KEY },
      });
      assert.equal(errored.code, 0);
      assert.equal(errored.stdout, expected);

      const unreachable = await runHookCommand(t, hook.argv, {
        stdin: hookPayload("SessionStart"),
        env: { ORRERY_URL: "http://127.0.0.1:1", ORRERY_API_KEY: ENV_KEY, ORRERY_HOOK_TIMEOUT_MS: "250" },
      });
      assert.equal(unreachable.code, 0);
      assert.equal(unreachable.stdout, expected);

      // A server that accepts the connection but never answers must not stall the session.
      const stalled = await startOrrery(t, () => {});
      const timedOut = await runHookCommand(t, hook.argv, {
        stdin: hookPayload("SessionStart"),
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
        stdin: hookPayload("SessionStart"),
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
      const oversized = JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: SESSION,
        padding: "A".repeat(2 * 1024 * 1024),
      });
      assert.ok(Buffer.byteLength(oversized) > 1024 * 1024);
      const result = await runHookCommand(t, hook.argv, {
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
      const modesEvent = integration.modesEvent ?? "PreToolUse";
      const [hook] = hooks.filter((entry) => entry.event === modesEvent);
      for (const mode of Object.keys(STDOUT_TEXT)) {
        const argv = hook.argv.filter((token) => !token.startsWith("--stdout="));
        argv.push(`--stdout=${mode}`);
        for (const stdin of ["", "{not json", "[]", "null", hookPayload(modesEvent)]) {
          // Unconfigured on purpose: the stdout contract must not depend on delivery.
          const result = await runHookCommand(t, argv, {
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
 *
 * Ambient variables are never inherited here beyond the safe baseline, so a
 * developer's shell exports cannot satisfy a test by accident. Non-secret names
 * (such as `XDG_CONFIG_HOME`, `APPDATA`, and `ORRERY_CONFIG_FILE`) pass through
 * the sanitizer unchanged; a secret-shaped name survives only when `settings`
 * declares it.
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

    // GEMINI_* names the sanitizer redacts are only kept via `settings`. If
    // ORRERY_AGENT_KEY survived, the env Credential Source would complete and
    // the hook would authenticate; because it is stripped, no request is sent.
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

    // XDG_CONFIG_HOME is not secret-shaped, so Gemini CLI's hook sanitizer
    // leaves it in place and the default config.json location resolves.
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
      // hookPayload carries a top-level `model` and `harness_version` that Gemini
      // CLI never sends and the mapper must therefore ignore.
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
