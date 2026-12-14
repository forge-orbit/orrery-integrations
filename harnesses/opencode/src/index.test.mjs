// Seam: OpenCode V2 In-Process Integration.
//
// These tests exercise the real plugin runtime against a loopback `node:http`
// Orrery server and a mock OpenCode V2 context. Every child environment is
// explicit; no test reads or mutates ambient `ORRERY_*` variables.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import defaultPlugin, {
  HARNESS,
  MCP_PROTOCOL_DEFAULT,
  OrreryMcpError,
  SCHEMA,
  SKILL_NAME,
  SKILL_PATH,
  buildEventReport,
  buildMcpServer,
  buildWaitTool,
  combineSignals,
  createOrreryPlugin,
  defineWithHost,
  formatModel,
  loadBundledSkill,
  mcpProtocol,
  parseSkillMarkdown,
  resolvePluginCredentials,
  sameLocation,
  sessionMetadata,
} from "./index.mjs";
import { CredentialError } from "./shared/credentials.mjs";
import { WAIT_TOOL_SCHEMA } from "./shared/inbox-wait.mjs";

const PLATFORM = "linux";
const LOCATION_A = { directory: "/workspace/alpha", workspaceID: "ws-a" };
const LOCATION_B = { directory: "/workspace/beta", workspaceID: "ws-b" };

function hermeticEnv(baseUrl, key = "opencode-test-key") {
  return { ORRERY_URL: baseUrl, ORRERY_API_KEY: key };
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

async function startServer(t, handler) {
  let failure;
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch((error) => {
      failure = error;
      try {
        response.writeHead(500).end();
      } catch {
        // The response may already be gone.
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    failure: () => failure,
  };
}

async function startHookServer(t) {
  const reports = [];
  const endpoint = await startServer(t, async (request, response) => {
    assert.equal(request.url, "/api/runs/hook");
    reports.push(JSON.parse(await readBody(request)));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  return { ...endpoint, reports };
}

/** A push-based async event stream that honors the subscription AbortSignal. */
function createEventStream() {
  const buffer = [];
  const waiters = [];
  let closed = false;
  const close = () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter({ done: true });
  };
  return {
    push(event) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ done: false, value: event });
      else buffer.push(event);
    },
    close,
    subscribe({ signal } = {}) {
      if (signal?.aborted) closed = true;
      signal?.addEventListener("abort", close, { once: true });
      return (async function* events() {
        try {
          while (!closed) {
            if (buffer.length > 0) {
              yield buffer.shift();
              continue;
            }
            const next = await new Promise((resolve) => waiters.push(resolve));
            if (next.done) return;
            yield next.value;
          }
        } finally {
          signal?.removeEventListener("abort", close);
        }
      })();
    },
  };
}

function createContext({
  stream,
  location,
  options = {},
  version = "2.4.5",
  sessions = {},
  mcp = true,
  tool = true,
  session = true,
} = {}) {
  const servers = new Map();
  const tools = new Map();
  const subscriptionSignals = [];
  const hydrationCalls = [];
  const transforms = { mcp: 0, tool: 0 };
  const context = {
    app: { version },
    location,
    options,
    event: {
      subscribe({ signal } = {}) {
        subscriptionSignals.push(signal);
        return stream.subscribe({ signal });
      },
    },
  };
  if (session) {
    context.session = {
      async get({ sessionID }) {
        hydrationCalls.push(sessionID);
        const value = sessions[sessionID];
        if (value instanceof Error) throw value;
        if (value === undefined) throw new Error(`unknown session ${sessionID}`);
        return value;
      },
    };
  }
  if (mcp) {
    context.mcp = {
      async transform(callback) {
        transforms.mcp += 1;
        callback({
          set(name, config) {
            servers.set(name, config);
          },
        });
        return { dispose: async () => {} };
      },
    };
  }
  if (tool) {
    context.tool = {
      async transform(callback) {
        transforms.tool += 1;
        callback({
          add(definition) {
            tools.set(definition.name, definition);
          },
        });
        return { dispose: async () => {} };
      },
    };
  }
  return { context, servers, tools, subscriptionSignals, hydrationCalls, transforms };
}

async function waitFor(predicate, { timeout = 3000, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function assertNoMarker(value, marker) {
  assert.ok(
    !JSON.stringify(value).includes(marker),
    `allowlisted metadata leaked ${marker}`,
  );
}

test("setup is non-blocking, registers remote MCP and the native wait tool, and reports the root lifecycle", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context, servers, tools, subscriptionSignals } = createContext({
    stream,
    location: LOCATION_A,
  });
  const plugin = createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
    waitOptions: { pollIntervalMs: 5 },
  });

  const cleanup = await Promise.race([
    plugin.setup(context),
    sleep(1000).then(() => assert.fail("setup(ctx) blocked on the event stream")),
  ]);
  assert.equal(typeof cleanup, "function");

  const server = servers.get("orrery");
  assert.ok(server, "expected the remote orrery MCP server");
  assert.equal(server.type, "remote");
  assert.equal(server.url, `${hook.baseUrl}/mcp`);
  assert.equal(server.headers.Authorization, "Bearer opencode-test-key");
  assert.equal(server.oauth, false);
  assert.equal(server.codemode, false);
  assert.equal(server.protocol, "legacy");

  const tool = tools.get("orrery_wait_for_input");
  assert.ok(tool, "expected the native orrery_wait_for_input tool");
  assert.deepEqual(tool.options, { codemode: false });
  assert.equal(tool.description, WAIT_TOOL_SCHEMA.description);
  assert.deepEqual(tool.input, WAIT_TOOL_SCHEMA.inputSchema);

  stream.push({
    type: "session.created",
    sessionID: "root-1",
    location: LOCATION_A,
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet" },
    parentID: undefined,
    prompt: "PROMPT_MARKER",
    transcript: "TRANSCRIPT_MARKER",
  });
  stream.push({ type: "session.execution.started", sessionID: "root-1" });
  stream.push({
    type: "session.step.started",
    sessionID: "root-1",
    agent: "reviewer",
    model: { providerID: "openai", id: "gpt-5" },
    messages: [{ text: "MESSAGE_MARKER" }],
  });
  stream.push({
    type: "session.tool.called",
    sessionID: "root-1",
    input: { command: "TOOL_INPUT_MARKER" },
    output: "TOOL_OUTPUT_MARKER",
    name: "shell",
  });
  stream.push({ type: "session.execution.succeeded", sessionID: "root-1" });

  await waitFor(() => hook.reports.length === 4, { label: "four root reports" });
  assert.equal(hook.failure(), undefined);

  const [started, stepHeartbeat, toolHeartbeat, ended] = hook.reports;
  assert.deepEqual(
    hook.reports.map(({ event }) => event),
    ["run_started", "run_heartbeat", "run_heartbeat", "run_ended"],
  );
  assert.equal(started.model, "anthropic/claude-sonnet");
  assert.equal(stepHeartbeat.model, "openai/gpt-5");
  assert.equal(toolHeartbeat.model, "openai/gpt-5");
  assert.equal(ended.model, "openai/gpt-5");
  for (const report of hook.reports) {
    assert.equal(report.schema, SCHEMA);
    assert.equal(report.runKey.harness, HARNESS);
    assert.equal(report.runKey.nativeSessionId, "root-1");
    assert.equal(report.harnessVersion, "2.4.5");
    assert.match(report.at, /^\d{4}-\d{2}-\d{2}T/);
    for (const key of Object.keys(report)) {
      assert.ok(
        ["schema", "event", "runKey", "model", "harnessVersion", "agentId", "agentType", "at"].includes(key),
        `unexpected report key ${key}`,
      );
    }
    assert.equal(report.agentId, undefined, "root events carry no child attribution");
  }
  for (const marker of [
    "PROMPT_MARKER",
    "TRANSCRIPT_MARKER",
    "MESSAGE_MARKER",
    "TOOL_INPUT_MARKER",
    "TOOL_OUTPUT_MARKER",
  ]) {
    assertNoMarker(hook.reports, marker);
  }

  await cleanup();
  assert.equal(subscriptionSignals.length, 1);
  assert.equal(subscriptionSignals[0].aborted, true, "cleanup must abort the subscription signal");
  stream.push({ type: "session.execution.started", sessionID: "root-2" });
  await sleep(50);
  assert.equal(hook.reports.length, 4, "no report may arrive after unload");
});

test("failed and interrupted root executions both report run_ended", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context } = createContext({ stream, location: LOCATION_A });
  const plugin = createOrreryPlugin({ env: hermeticEnv(hook.baseUrl), platform: PLATFORM });
  const cleanup = await plugin.setup(context);

  for (const outcome of ["failed", "interrupted"]) {
    const sessionID = `root-${outcome}`;
    stream.push({ type: "session.created", sessionID, location: LOCATION_A, agent: "build" });
    stream.push({ type: "session.execution.started", sessionID });
    stream.push({ type: `session.execution.${outcome}`, sessionID, reason: "user" });
    await waitFor(
      () => hook.reports.filter((report) => report.runKey.nativeSessionId === sessionID).length === 2,
      { label: `${outcome} lifecycle` },
    );
    const reports = hook.reports.filter((report) => report.runKey.nativeSessionId === sessionID);
    assert.deepEqual(reports.map(({ event }) => event), ["run_started", "run_ended"]);
  }
  await cleanup();
  assert.equal(hook.failure(), undefined);
});

test("child sessions hydrate a cache miss, update agent/model selections, and always carry the parent run key", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const sessions = {
    "child-1": {
      id: "child-1",
      parentID: "root-parent",
      agent: "explore",
      model: { providerID: "anthropic", id: "haiku" },
      location: LOCATION_A,
    },
  };
  const { context, hydrationCalls } = createContext({ stream, location: LOCATION_A, sessions });
  const plugin = createOrreryPlugin({ env: hermeticEnv(hook.baseUrl), platform: PLATFORM });
  const cleanup = await plugin.setup(context);

  // Cache miss: no session.created preceded the child execution.
  stream.push({ type: "session.execution.started", sessionID: "child-1" });
  stream.push({ type: "session.agent.selected", sessionID: "child-1", agent: "review" });
  stream.push({
    type: "session.model.selected",
    sessionID: "child-1",
    model: { providerID: "openai", id: "gpt-5-mini" },
  });
  stream.push({ type: "session.execution.succeeded", sessionID: "child-1" });

  // Cache hit: session.created plus a selection update must not hydrate.
  stream.push({
    type: "session.created",
    sessionID: "child-2",
    parentID: "root-parent",
    agent: "old-agent",
    location: LOCATION_A,
  });
  stream.push({ type: "session.agent.selected", sessionID: "child-2", agent: "explore" });
  stream.push({ type: "session.execution.started", sessionID: "child-2" });
  stream.push({ type: "session.execution.interrupted", sessionID: "child-2" });

  await waitFor(() => hook.reports.length === 4, { label: "four child reports" });
  assert.deepEqual(hydrationCalls, ["child-1"], "a cached child must not be hydrated again");

  const child1Started = hook.reports[0];
  assert.equal(child1Started.event, "child_started");
  assert.equal(child1Started.runKey.nativeSessionId, "root-parent");
  assert.equal(child1Started.agentId, "child-1");
  assert.equal(child1Started.agentType, "explore");
  assert.equal(child1Started.model, "anthropic/haiku");

  const child1Ended = hook.reports[1];
  assert.equal(child1Ended.event, "child_ended");
  assert.equal(child1Ended.runKey.nativeSessionId, "root-parent");
  assert.equal(child1Ended.agentId, "child-1");
  assert.equal(child1Ended.agentType, "review");
  assert.equal(child1Ended.model, "openai/gpt-5-mini");

  const child2Started = hook.reports[2];
  assert.equal(child2Started.event, "child_started");
  assert.equal(child2Started.agentId, "child-2");
  assert.equal(child2Started.agentType, "explore");

  const child2Ended = hook.reports[3];
  assert.equal(child2Ended.event, "child_ended");
  assert.equal(child2Ended.agentId, "child-2");
  assert.equal(child2Ended.agentType, "explore");

  for (const report of hook.reports.filter(({ event }) => event.startsWith("child_"))) {
    assert.equal(report.runKey.nativeSessionId, "root-parent");
    assert.ok(report.agentId !== null && report.agentId !== undefined, "child_ended must never be anonymous");
  }

  await cleanup();
  assert.equal(hook.failure(), undefined);
});

test("an early agent/model selection never suppresses hydration of parentID and location", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const sessions = {
    "early-child": {
      id: "early-child",
      parentID: "root-early",
      agent: "explore",
      location: LOCATION_A,
    },
  };
  const { context, hydrationCalls } = createContext({ stream, location: LOCATION_A, sessions });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  // Selection events arrive before session.created, so they must create only a
  // partial cache entry (hydrated: false) rather than suppressing hydration.
  stream.push({ type: "session.agent.selected", sessionID: "early-child", agent: "review" });
  stream.push({
    type: "session.model.selected",
    sessionID: "early-child",
    model: { providerID: "openai", id: "gpt-5" },
  });
  stream.push({ type: "session.execution.started", sessionID: "early-child" });

  await waitFor(() => hook.reports.length === 1, { label: "hydrated child start" });
  assert.deepEqual(hydrationCalls, ["early-child"]);
  const report = hook.reports[0];
  assert.equal(report.event, "child_started");
  assert.equal(report.runKey.nativeSessionId, "root-early");
  assert.equal(report.agentId, "early-child");
  assert.equal(report.agentType, "explore", "the hydrated agent must win over the partial selection");
  assert.equal(report.model, "openai/gpt-5", "the selected model must survive hydration");

  await cleanup();
  assert.equal(hook.failure(), undefined);
});

test("an empty event.location falls back to the cached session location", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context } = createContext({ stream, location: LOCATION_A });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  stream.push({ type: "session.created", sessionID: "root-empty-location", location: LOCATION_A });
  stream.push({ type: "session.execution.started", sessionID: "root-empty-location", location: {} });

  await waitFor(() => hook.reports.length === 1, { label: "fallback-location report" });
  assert.equal(hook.reports[0].event, "run_started");
  assert.equal(hook.reports[0].runKey.nativeSessionId, "root-empty-location");
  await cleanup();
});

test("a whitespace-only ctx.location directory never drops every event", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context } = createContext({ stream, location: { directory: "   " } });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  stream.push({
    type: "session.created",
    sessionID: "root-whitespace",
    location: { directory: "/another/workspace" },
  });
  stream.push({ type: "session.execution.started", sessionID: "root-whitespace" });

  await waitFor(() => hook.reports.length === 1, { label: "whitespace-location report" });
  assert.equal(hook.reports[0].event, "run_started");
  assert.equal(hook.reports[0].runKey.nativeSessionId, "root-whitespace");
  await cleanup();
});

test("a parent finishing before a child still correlates child_ended on the parent run", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context } = createContext({ stream, location: LOCATION_A });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  stream.push({ type: "session.created", sessionID: "root-race", location: LOCATION_A, agent: "build" });
  stream.push({
    type: "session.created",
    sessionID: "child-race",
    parentID: "root-race",
    agent: "explore",
    location: LOCATION_A,
  });
  stream.push({ type: "session.execution.started", sessionID: "root-race" });
  stream.push({ type: "session.execution.succeeded", sessionID: "root-race" });
  stream.push({ type: "session.execution.started", sessionID: "child-race" });
  stream.push({ type: "session.execution.interrupted", sessionID: "child-race" });

  await waitFor(() => hook.reports.length === 4, { label: "parent-before-child reports" });
  assert.deepEqual(
    hook.reports.map(({ event }) => event),
    ["run_started", "run_ended", "child_started", "child_ended"],
  );
  const childEnded = hook.reports[3];
  assert.equal(childEnded.runKey.nativeSessionId, "root-race");
  assert.equal(childEnded.agentId, "child-race");
  assert.equal(childEnded.agentType, "explore", "the parent cache must survive its own terminal event");

  await cleanup();
  assert.equal(hook.failure(), undefined);
});

test("a multi-turn root session keeps cached metadata when ctx.session.get is unavailable", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context, hydrationCalls } = createContext({
    stream,
    location: LOCATION_A,
    session: false,
  });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  stream.push({
    type: "session.created",
    sessionID: "root-turns",
    location: LOCATION_A,
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet" },
  });
  stream.push({ type: "session.execution.started", sessionID: "root-turns" });
  stream.push({ type: "session.execution.succeeded", sessionID: "root-turns" });
  stream.push({ type: "session.execution.started", sessionID: "root-turns" });

  await waitFor(() => hook.reports.length === 3, { label: "two root turns" });
  assert.deepEqual(
    hook.reports.map(({ event }) => event),
    ["run_started", "run_ended", "run_started"],
  );
  for (const report of hook.reports) {
    assert.equal(report.runKey.nativeSessionId, "root-turns");
    assert.equal(report.model, "anthropic/claude-sonnet");
  }
  assert.deepEqual(hydrationCalls, [], "the root cache must survive a terminal event");

  await cleanup();
  assert.equal(hook.failure(), undefined);
});

test("server-wide events are reported exactly once across multiple plugin locations", async (t) => {
  const hook = await startHookServer(t);
  const streamA = createEventStream();
  const streamB = createEventStream();
  const contextA = createContext({ stream: streamA, location: LOCATION_A });
  const contextB = createContext({ stream: streamB, location: LOCATION_B });
  const environment = hermeticEnv(hook.baseUrl);
  const cleanupA = await createOrreryPlugin({ env: environment, platform: PLATFORM }).setup(contextA.context);
  const cleanupB = await createOrreryPlugin({ env: environment, platform: PLATFORM }).setup(contextB.context);

  const events = [
    { type: "session.created", sessionID: "root-alpha", location: LOCATION_A, agent: "build" },
    { type: "session.execution.started", sessionID: "root-alpha" },
    { type: "session.execution.succeeded", sessionID: "root-alpha" },
    { type: "session.created", sessionID: "root-beta", location: LOCATION_B, agent: "build" },
    { type: "session.execution.started", sessionID: "root-beta" },
    { type: "session.execution.failed", sessionID: "root-beta" },
  ];
  for (const event of events) {
    streamA.push(event);
    streamB.push(structuredClone(event));
  }

  await waitFor(() => hook.reports.length === 4, { label: "one report per event per matching location" });
  const bySession = new Map();
  for (const report of hook.reports) {
    const list = bySession.get(report.runKey.nativeSessionId) ?? [];
    list.push(report.event);
    bySession.set(report.runKey.nativeSessionId, list);
  }
  assert.deepEqual(bySession.get("root-alpha"), ["run_started", "run_ended"]);
  assert.deepEqual(bySession.get("root-beta"), ["run_started", "run_ended"]);
  assert.equal(hook.reports.length, 4, "the non-matching location must not report duplicates");

  await cleanupA();
  await cleanupB();
  assert.equal(hook.failure(), undefined);
});

test("location filtering hydrates unknown sessions and ignores another workspace", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const sessions = {
    "foreign-session": {
      id: "foreign-session",
      parentID: "foreign-parent",
      agent: "explore",
      location: LOCATION_B,
    },
  };
  const { context, hydrationCalls } = createContext({ stream, location: LOCATION_A, sessions });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);

  stream.push({ type: "session.execution.started", sessionID: "foreign-session" });
  await waitFor(() => hydrationCalls.length === 1, { label: "foreign session hydration" });
  await sleep(50);
  assert.equal(hook.reports.length, 0, "another workspace must never be reported");
  await cleanup();
});

test("Credential Source resolution never mixes plugin options, environment, and config.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orrery-opencode-credentials-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({
    version: 1,
    url: "https://config.example/root",
    apiKeyFile: "agent.key",
  }));
  await writeFile(join(dir, "agent.key"), "config-key\n", { mode: 0o600 });

  const projectDir = join(dir, "project");
  await mkdir(join(projectDir, "keys"), { recursive: true });
  await writeFile(join(projectDir, "config.json"), JSON.stringify({
    version: 1,
    url: "https://project.example/root",
    apiKeyFile: "keys/agent.key",
  }));
  await writeFile(join(projectDir, "keys", "agent.key"), "project-key\n", { mode: 0o600 });

  const mixedEnv = {
    ORRERY_URL: "https://env.example",
    ORRERY_API_KEY: "env-key",
    ORRERY_CONFIG_FILE: configPath,
  };
  const fromOptions = await resolvePluginCredentials({
    options: { url: "https://options.example/proxy", apiKey: "options-key" },
    env: mixedEnv,
    platform: PLATFORM,
  });
  assert.equal(fromOptions.source, "options");
  assert.equal(fromOptions.url.href, "https://options.example/proxy");
  assert.equal(fromOptions.key, "options-key");

  await assert.rejects(
    resolvePluginCredentials({ options: { url: "https://options.example/proxy" }, env: mixedEnv, platform: PLATFORM }),
    (error) => error.code === "options-incomplete",
    "a partial options URL must not borrow the environment key",
  );
  await assert.rejects(
    resolvePluginCredentials({ options: { apiKey: "options-key" }, env: mixedEnv, platform: PLATFORM }),
    (error) => error.code === "options-invalid-url",
    "a partial options key must not borrow the environment URL",
  );

  const expanded = [];
  const fromKeyFile = await resolvePluginCredentials({
    options: { url: "https://options.example", apiKeyFile: "~/orrery/agent.key" },
    env: { HOME: "/home/tester" },
    platform: PLATFORM,
    readFile: async (path) => {
      expanded.push(path);
      return "file-key\n";
    },
  });
  assert.deepEqual(expanded, ["/home/tester/orrery/agent.key"]);
  assert.equal(fromKeyFile.key, "file-key");

  const fromConfigOption = await resolvePluginCredentials({
    options: { configFile: configPath },
    env: { HOME: dir },
    platform: PLATFORM,
  });
  assert.equal(fromConfigOption.source, "config");
  assert.equal(fromConfigOption.url.href, "https://config.example/root");
  assert.equal(fromConfigOption.key, "config-key");

  const fromConfigWithDiagnostics = await resolvePluginCredentials({
    options: { configFile: configPath },
    env: { HOME: dir, ORRERY_HOOK_DEBUG: "1", ORRERY_HOOK_TIMEOUT_MS: "1500" },
    platform: PLATFORM,
  });
  assert.equal(
    fromConfigWithDiagnostics.source,
    "config",
    "non-credential ORRERY_* variables must not disable options.configFile",
  );
  assert.equal(fromConfigWithDiagnostics.key, "config-key");

  const fromRelativeProjectConfig = await resolvePluginCredentials({
    options: { configFile: "config.json" },
    env: { HOME: dir },
    platform: PLATFORM,
    directory: projectDir,
  });
  assert.equal(fromRelativeProjectConfig.source, "config");
  assert.equal(fromRelativeProjectConfig.url.href, "https://project.example/root");
  assert.equal(fromRelativeProjectConfig.key, "project-key");

  const fromRelativeProjectKeyFile = await resolvePluginCredentials({
    options: { url: "https://options.example", apiKeyFile: "keys/agent.key" },
    env: { HOME: dir },
    platform: PLATFORM,
    directory: projectDir,
  });
  assert.equal(fromRelativeProjectKeyFile.source, "options");
  assert.equal(fromRelativeProjectKeyFile.key, "project-key");

  await assert.rejects(
    resolvePluginCredentials({
      options: { configFile: configPath },
      env: { ORRERY_URL: "https://env.example" },
      platform: PLATFORM,
    }),
    (error) => error.code === "env-incomplete",
    "a credential ORRERY_* environment variable must disable options.configFile",
  );

  const fromEnv = await resolvePluginCredentials({
    env: { ORRERY_URL: "https://env.example/proxy", ORRERY_API_KEY: "env-key" },
    platform: PLATFORM,
  });
  assert.equal(fromEnv.source, "env");
  assert.equal(fromEnv.url.href, "https://env.example/proxy");
  assert.equal(fromEnv.key, "env-key");

  const fromConfig = await resolvePluginCredentials({
    env: { ORRERY_CONFIG_FILE: configPath },
    platform: PLATFORM,
  });
  assert.equal(fromConfig.source, "config");
  assert.equal(fromConfig.key, "config-key");
});

test("an unconfigured or partial plugin option set does not crash setup or register a broken MCP server", async (t) => {
  const hook = await startHookServer(t);
  const stream = createEventStream();
  const { context, transforms, servers } = createContext({
    stream,
    location: LOCATION_A,
    options: { url: hook.baseUrl },
  });
  const cleanup = await createOrreryPlugin({
    env: hermeticEnv(hook.baseUrl),
    platform: PLATFORM,
  }).setup(context);
  assert.equal(typeof cleanup, "function");
  assert.equal(transforms.mcp, 0, "partial options must not register a server");
  assert.equal(servers.size, 0, "partial options must not register a broken server");
  await cleanup();

  const noMcp = createContext({ stream: createEventStream(), location: LOCATION_A, mcp: false });
  const noMcpCleanup = await createOrreryPlugin({
    env: {},
    platform: PLATFORM,
  }).setup(noMcp.context);
  assert.equal(typeof noMcpCleanup, "function");
  await noMcpCleanup();
});

test("injected env controls lifecycle delivery instead of ambient process.env", async (t) => {
  const reports = [];
  const endpoint = await startServer(t, async (request, response) => {
    assert.equal(request.url, "/api/runs/hook");
    const report = JSON.parse(await readBody(request));
    await sleep(100);
    if (response.destroyed) return;
    reports.push(report);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const previous = process.env.ORRERY_HOOK_TIMEOUT_MS;
  process.env.ORRERY_HOOK_TIMEOUT_MS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.ORRERY_HOOK_TIMEOUT_MS;
    else process.env.ORRERY_HOOK_TIMEOUT_MS = previous;
  });

  const stream = createEventStream();
  const { context } = createContext({ stream, location: LOCATION_A });
  const cleanup = await createOrreryPlugin({
    env: { ...hermeticEnv(endpoint.baseUrl), ORRERY_HOOK_TIMEOUT_MS: "5000" },
    platform: PLATFORM,
  }).setup(context);

  stream.push({ type: "session.execution.started", sessionID: "root-timeout", location: LOCATION_A });
  await waitFor(() => reports.length === 1, { label: "delivery under the injected timeout" });
  assert.equal(reports[0].runKey.nativeSessionId, "root-timeout");
  await cleanup();
});

test("buildMcpServer preserves a reverse-proxy subpath, disables OAuth and Code Mode, and normalizes protocol", () => {
  const server = buildMcpServer(
    { url: "https://orrery.example/company/proxy", key: "secret-key" },
    { protocol: "auto" },
  );
  assert.deepEqual(server, {
    type: "remote",
    url: "https://orrery.example/company/proxy/mcp",
    headers: { Authorization: "Bearer secret-key" },
    oauth: false,
    codemode: false,
    protocol: "auto",
  });
  assert.equal(mcpProtocol(undefined), MCP_PROTOCOL_DEFAULT);
  assert.equal(mcpProtocol("2026-07-28"), "2026-07-28");
  assert.equal(mcpProtocol("bogus"), "legacy");
});

test("helper mappers keep only allowlisted metadata", () => {
  assert.equal(formatModel({ providerID: "anthropic", id: "claude" }), "anthropic/claude");
  assert.equal(formatModel("openai/gpt-5"), "openai/gpt-5");
  assert.equal(formatModel({ id: "missing-provider" }), null);
  assert.deepEqual(
    sessionMetadata({
      parentID: "root",
      agent: "explore",
      model: { providerID: "p", id: "m" },
      location: LOCATION_A,
      prompt: "ignored",
    }),
    { parentID: "root", agent: "explore", model: "p/m", location: LOCATION_A },
  );
  assert.equal(sameLocation(LOCATION_A, { ...LOCATION_A, project: { id: "p" } }), true);
  assert.equal(sameLocation(LOCATION_A, LOCATION_B), false);

  const report = buildEventReport(
    "session.execution.succeeded",
    "child",
    { parentID: "root", agent: "explore" },
    { harnessVersion: "2.4.5", at: "2026-01-01T00:00:00.000Z" },
  );
  assert.deepEqual(report, {
    schema: SCHEMA,
    event: "child_ended",
    runKey: { harness: HARNESS, nativeSessionId: "root" },
    model: null,
    harnessVersion: "2.4.5",
    at: "2026-01-01T00:00:00.000Z",
    agentId: "child",
    agentType: "explore",
  });
  assert.equal(
    buildEventReport("session.execution.succeeded", "child", { parentID: null }, {}).agentId,
    undefined,
  );

  const controllerA = new AbortController();
  const controllerB = new AbortController();
  const combined = combineSignals(controllerA.signal, controllerB.signal);
  controllerA.abort();
  assert.equal(combined.aborted, true);
  assert.equal(combineSignals(undefined, null), undefined);
});

test("defineWithHost applies Plugin.define when present and falls back to the plain definition", async () => {
  const definition = { id: "orrery", setup: () => {} };
  const defined = await defineWithHost(definition, {
    Plugin: { define: (plugin) => ({ ...plugin, defined: true }) },
  });
  assert.equal(defined.defined, true);
  assert.equal(defined.id, "orrery");

  const fallback = await defineWithHost(definition, {});
  assert.equal(fallback, definition);
  const absent = await defineWithHost(definition);
  assert.equal(absent, definition);

  assert.equal(defaultPlugin.id, "orrery");
  assert.equal(typeof defaultPlugin.setup, "function");
});

async function startWaitServer(t, { answerAtRead = 2, holdOpen = false } = {}) {
  const traces = new Map();
  const requests = [];
  const endpoint = await startServer(t, async (request, response) => {
    assert.equal(request.url, "/mcp");
    assert.equal(request.headers.authorization, "Bearer tool-key");
    const rpc = JSON.parse(await readBody(request));
    requests.push(rpc);
    const name = rpc.params?.name;
    const args = rpc.params?.arguments ?? {};
    const trace = traces.get(args.issueId);
    assert.ok(trace, `unexpected issue ${args.issueId}`);
    let result;
    switch (name) {
      case "list_issue_questions": {
        trace.reads += 1;
        const status = holdOpen || trace.reads < answerAtRead ? "open" : "answered";
        const question = {
          id: trace.questionId,
          runId: trace.runId,
          status,
          ...(status === "open" ? {} : { answer: "green" }),
        };
        result = { structuredContent: { questions: [question] } };
        break;
      }
      case "resume_work_session": {
        assert.equal(args.runId, trace.runId, "the wait must inspect the requesting run");
        result = {
          structuredContent: {
            resume: {
              disposition: "active",
              session: {
                id: "session-1",
                stopRequested: false,
                ...(trace.lease === "missing"
                  ? {}
                  : {
                    leaseExpiresAt: new Date(
                      Date.now() + (trace.lease === "due" ? 30_000 : 240_000),
                    ).toISOString(),
                  }),
              },
            },
          },
        };
        break;
      }
      case "renew_claim": {
        trace.renewals.push(args.sessionId);
        assert.equal(args.sessionId, "session-1", "renewal must send the original work-session ID");
        result = { structuredContent: { session: { stopRequested: false } } };
        break;
      }
      default:
        assert.fail(`unexpected MCP tool ${name}`);
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  return {
    ...endpoint,
    requests,
    traces,
    add(issueId, options = {}) {
      traces.set(issueId, {
        issueId,
        questionId: options.questionId ?? "question-1",
        runId: options.runId ?? "run-1",
        lease: options.lease ?? "due",
        reads: 0,
        renewals: [],
      });
    },
  };
}

test("the native wait tool renews due and missing leases, streams progress, and returns the answer", async (t) => {
  const mcp = await startWaitServer(t);
  mcp.add("issue-due");
  mcp.add("issue-missing", { questionId: "question-2", lease: "missing" });

  const stream = createEventStream();
  const { context, tools } = createContext({ stream, location: LOCATION_A });
  const plugin = createOrreryPlugin({
    env: { ORRERY_URL: mcp.baseUrl, ORRERY_API_KEY: "tool-key" },
    platform: PLATFORM,
    waitOptions: { pollIntervalMs: 5 },
  });
  const cleanup = await plugin.setup(context);
  const tool = tools.get("orrery_wait_for_input");
  assert.ok(tool);

  for (const [issueId, questionId] of [["issue-due", "question-1"], ["issue-missing", "question-2"]]) {
    const progress = [];
    const result = await tool.execute(
      { issueId, questionId, runId: "run-1", sessionId: "session-1" },
      {
        signal: new AbortController().signal,
        progress: (update) => {
          progress.push(update);
          return Promise.resolve();
        },
      },
    );
    const value = JSON.parse(result.content[0].text);
    assert.equal(value.question.status, "answered");
    assert.equal(value.question.answer, "green");
    assert.equal(mcp.traces.get(issueId).renewals.length, 1, "due and missing leases must renew once");
    assert.equal(mcp.traces.get(issueId).renewals[0], "session-1");
    assert.ok(progress.some(({ status }) => status === "open"));
    assert.ok(progress.some(({ status }) => status === "answered"));
    for (const update of progress) {
      assert.ok(update.remainingMs >= 0 && update.remainingMs <= 20_000);
      assert.ok(update.elapsedMs >= 0);
    }
  }

  await cleanup();
  assert.equal(mcp.failure(), undefined);
});

test("the native wait tool aborts on context.signal and on plugin unload", async (t) => {
  const mcp = await startWaitServer(t, { holdOpen: true });
  mcp.add("issue-abort", { lease: "fresh" });
  mcp.add("issue-unload", { questionId: "question-unload", lease: "fresh" });

  const stream = createEventStream();
  const { context, tools } = createContext({ stream, location: LOCATION_A });
  const plugin = createOrreryPlugin({
    env: { ORRERY_URL: mcp.baseUrl, ORRERY_API_KEY: "tool-key" },
    platform: PLATFORM,
    waitOptions: { pollIntervalMs: 5000 },
  });
  const cleanup = await plugin.setup(context);
  const tool = tools.get("orrery_wait_for_input");

  const controller = new AbortController();
  const interrupted = tool.execute(
    { issueId: "issue-abort", questionId: "question-1", runId: "run-1", sessionId: "session-1" },
    { signal: controller.signal },
  );
  await waitFor(() => mcp.requests.some(({ params }) => params?.name === "resume_work_session"), {
    label: "wait to reach the polling loop",
  });
  controller.abort();
  await assert.rejects(interrupted, (error) => error.name === "AbortError" || /abort/i.test(error.message));

  const unloaded = tool.execute(
    { issueId: "issue-unload", questionId: "question-unload", runId: "run-1", sessionId: "session-1" },
    { signal: new AbortController().signal },
  );
  await waitFor(
    () => mcp.requests.filter(({ params }) => params?.name === "resume_work_session").length >= 2,
    { label: "the second wait to start" },
  );
  await cleanup();
  await assert.rejects(unloaded, (error) => error.name === "AbortError" || /abort/i.test(error.message));
});

test("the native wait tool refuses 302 redirects and never replays the key", async (t) => {
  let targetHits = 0;
  const target = await startServer(t, async (request, response) => {
    targetHits += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { structuredContent: { questions: [] } },
    }));
  });
  const redirect = await startServer(t, async (request, response) => {
    response.writeHead(302, { location: `${target.baseUrl}/mcp` });
    response.end();
  });

  const stream = createEventStream();
  const { context, tools } = createContext({ stream, location: LOCATION_A });
  const plugin = createOrreryPlugin({
    env: { ORRERY_URL: redirect.baseUrl, ORRERY_API_KEY: "tool-key" },
    platform: PLATFORM,
    waitOptions: { pollIntervalMs: 5 },
  });
  const cleanup = await plugin.setup(context);
  const tool = tools.get("orrery_wait_for_input");

  await assert.rejects(tool.execute(
    { issueId: "issue-1", questionId: "question-1", runId: "run-1", sessionId: "session-1" },
    { signal: new AbortController().signal },
  ));
  assert.equal(targetHits, 0, "a redirect must never reach the new origin");

  await cleanup();
});

test("the native wait tool redacts credential-shaped failures and transport errors", async () => {
  const secret = "sk-liveSECRET1234567890";
  const input = { issueId: "issue-1", questionId: "question-1", runId: "run-1", sessionId: "session-1" };
  const signal = new AbortController().signal;

  const credentialTool = buildWaitTool({
    resolveCredentialsImpl: async () => {
      throw new CredentialError("bad-key", `Authorization: Bearer ${secret}`);
    },
  });
  await assert.rejects(
    credentialTool.execute(input, { signal }),
    (error) => {
      assert.ok(error instanceof OrreryMcpError);
      assert.ok(!error.message.includes(secret), "the credential must be redacted");
      assert.match(error.message, /Bearer <redacted>/);
      return true;
    },
  );

  const transportTool = buildWaitTool({
    resolveCredentialsImpl: async () => ({ url: "http://127.0.0.1:1", key: `orr_ak_${secret}` }),
    fetchImpl: async () => {
      throw new TypeError(`connect failed with ${secret}`);
    },
  });
  await assert.rejects(
    transportTool.execute(input, { signal }),
    (error) => {
      assert.ok(error instanceof OrreryMcpError);
      assert.equal(error.message, "Orrery wait failed.");
      return true;
    },
  );
});

test("setup registers the bundled orrery-workflow skill via ctx.skill.transform", async () => {
  const loaded = await loadBundledSkill();
  assert.equal(loaded.id, SKILL_NAME);
  assert.equal(loaded.name, SKILL_NAME);
  assert.equal(loaded.autoinvoke, true);
  assert.equal(loaded.path, SKILL_PATH);
  assert.ok(loaded.description && loaded.description.length > 0);
  assert.ok(!loaded.content.startsWith("---"), "skill content must omit YAML frontmatter");
  assert.ok(loaded.content.includes("orrery_wait_for_input"));

  const registered = new Map();
  const stream = createEventStream();
  const { context } = createContext({ stream, location: LOCATION_A });
  context.skill = {
    async transform(callback) {
      callback({
        get: (id) => registered.get(id),
        add: (skill) => registered.set(skill.id, skill),
      });
    },
  };

  const plugin = createOrreryPlugin({ env: {}, platform: PLATFORM });
  const cleanup = await plugin.setup(context);
  const skill = registered.get(SKILL_NAME);
  assert.ok(skill, "orrery-workflow skill must be registered");
  assert.equal(skill.path, SKILL_PATH);
  assert.equal(skill.autoinvoke, true);
  assert.ok(skill.content.includes("claim_issue"));
  await cleanup();

  // Existing skill with the same id is preserved rather than overwritten.
  const custom = { id: SKILL_NAME, name: SKILL_NAME, path: "/custom/SKILL.md", content: "custom" };
  registered.set(SKILL_NAME, custom);
  const cleanupAgain = await plugin.setup(context);
  assert.equal(registered.get(SKILL_NAME), custom);
  await cleanupAgain();

  // parseSkillMarkdown falls back cleanly when frontmatter is absent.
  const bare = parseSkillMarkdown("# Plain body\n", "/tmp/SKILL.md");
  assert.equal(bare.id, SKILL_NAME);
  assert.equal(bare.description, undefined);
  assert.equal(bare.content, "# Plain body");
});
