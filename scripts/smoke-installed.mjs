import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const [workspaceId, projectId] = args;
const { ORRERY_URL, ORRERY_SMOKE_HUMAN_FILE } = process.env;
assert.ok(args.length === 2 && workspaceId && projectId && ORRERY_URL && ORRERY_SMOKE_HUMAN_FILE,
  "Set ORRERY_URL and ORRERY_SMOKE_HUMAN_FILE, then pass the disposable workspace and project IDs.");
assert.ok(process.env.ORRERY_API_KEY_FILE, "Set ORRERY_API_KEY_FILE to the disposable agent key file.");
const repoRoot = process.cwd();
const human = JSON.parse(await readFile(ORRERY_SMOKE_HUMAN_FILE, "utf8"));
const dir = await mkdtemp(join(tmpdir(), "orrery-package-"));
const market = `orrery-smoke-${randomUUID().slice(0, 8)}`;
const plugin = `orrery@${market}`;
const work = join(dir, "work");
const trace = join(dir, "codex-hooks.jsonl");
const publishedPlugins = ["orrery@forge-orbit", "orrery@orrery"];
let claudeBridge;
const codexPluginOverrides = publishedPlugins.flatMap((id) => ["-c", `plugins."${id}".enabled=false`]);
const claudePluginOverrides = JSON.stringify({
  enabledPlugins: Object.fromEntries(publishedPlugins.map((id) => [id, false])),
});

function cliResult(command, args, env = process.env) {
  return spawnSync(command, args, { cwd: work, env, encoding: "utf8", timeout: 120_000 });
}

function cli(command, args, env = process.env) {
  const result = cliResult(command, args, env);
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed (${result.error?.code ?? result.status})${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

const parseLines = (body) => body.split("\n").filter((line) => line.startsWith("{")).map(JSON.parse);
const coverage = new Map();
const cleanupHooks = [];
function mark(harness, checks) {
  coverage.set(harness, { ...(coverage.get(harness) ?? {}), ...checks });
}
const packageOnly = new Set((process.env.ORRERY_SMOKE_PACKAGE_ONLY ?? "")
  .split(",").map((value) => value.trim()).filter(Boolean));
function commandAvailable(name) {
  return spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
}
function cliUsable(harness, command) {
  return !packageOnly.has("all") && !packageOnly.has(harness) && !packageOnly.has(command)
    && commandAvailable(command);
}
function devinUsable() {
  return cliUsable("devin", "devin")
    && spawnSync("devin", ["auth", "status"], { encoding: "utf8" }).status === 0;
}
function providerBlocked(text) {
  return /quota|rate limit|RESOURCE_EXHAUSTED|usage limit|organization has disabled|no longer supported/i.test(text);
}
function deliveredEvents(reports, nativeSessionId) {
  return new Set(reports.filter((row) => row.accepted && row.nativeSessionId === nativeSessionId)
    .map((row) => row.event));
}
function bridgeEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("ORRERY_")) delete env[key];
  return { ...env, ORRERY_URL, ORRERY_API_KEY_FILE: process.env.ORRERY_API_KEY_FILE, ...extra };
}
async function runStatus(harness, nativeSessionId) {
  const inventory = await api(`/api/workspaces/${workspaceId}/runs`);
  return (Array.isArray(inventory) ? inventory : inventory.runs)
    .find((row) => row.harness === harness && row.nativeSessionId === nativeSessionId);
}
async function parseTrace(path) {
  try {
    return parseLines(await readFile(path, "utf8"));
  } catch {
    return [];
  }
}
async function checkBridgeInbox({ harness, bridgePath, runKeyHarness = harness, label = harness }) {
  const child = spawn(process.execPath, [bridgePath], {
    cwd: work, env: bridgeEnv(), stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function rpc(method, params) {
    const id = ++sequence;
    send({ id, method, params });
    for (;;) {
      const next = await lines.next();
      assert.equal(next.done, false, `${label} bridge stopped during ${method}`);
      const event = JSON.parse(next.value);
      if (event.id !== id || event.method) continue;
      assert.ok(!event.error, `${label} bridge ${method}: ${event.error?.message}`);
      return event.result;
    }
  }
  async function call(tool, args) {
    const result = await rpc("tools/call", { name: tool, arguments: args });
    assert.ok(!result.isError, `${label} bridge ${tool} returned an error: ${JSON.stringify(result)}`);
    return result.structuredContent;
  }
  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "orrery-package-smoke", version: "1" },
    });
    send({ method: "notifications/initialized" });
    const { projects } = await call("list_projects", { workspaceId });
    assert.ok(projects.some((project) => project.id === projectId), `${label} installed bridge authenticated`);
    const { issue } = await call("create_issue", {
      projectId, title: `Package smoke ${market} ${label}`, status: "todo",
    });
    const { runId } = await call("orrery_run_checkin", {
      event: "run_started", runKey: { harness: runKeyHarness, nativeSessionId: `smoke-${label}-${market}` },
    });
    const { session } = await call("claim_issue", { issueId: issue.id, runId });
    const { question } = await call("ask_for_input", {
      issueId: issue.id, runId, question: "Which test color, blue or green?",
      proposedFallback: "Leave unchanged.",
    });
    const waiting = call("orrery_wait_for_input", {
      issueId: issue.id, questionId: question.id, runId, sessionId: session.id,
    });
    await sleep(750);
    await api(`/api/questions/${question.id}/answer`, { answer: "green" });
    const observed = await waiting;
    assert.equal(observed.question.status, "answered");
    assert.equal(observed.question.answer, "green");
    const planSteps = [
      { title: "Ask human for color", status: "done" },
      { title: "Update issue body", status: "now" },
      { title: "Close work session", status: "next" },
    ];
    const { session: progressed } = await call("report_progress", {
      issueId: issue.id,
      sessionId: session.id,
      summary: `Installed ${label} bridge received green.`,
      planSteps,
    });
    assert.deepEqual(progressed.planSteps, planSteps);
    assert.equal(progressed.stopRequested, false);
    const body = `Installed ${label} bridge received green.`;
    await call("update_issue", { issueId: issue.id, body });
    await call("stop_session", { issueId: issue.id, sessionId: session.id, outcome: "done" });
    await call("orrery_run_checkin", { event: "run_ended", runKey: null, runId });
    const { issue: final } = await call("get_issue", { issueId: issue.id });
    assert.equal(final.status, "done");
    assert.equal(final.needsInput, false);
    assert.equal(final.body, body);
    console.log(`${label} installed bridge authenticated and completed an inbox wait.`);
  } finally {
    child.stdin.end();
    child.kill();
  }
}
async function mcpHttp(method, params, { auth = false } = {}) {
  const response = await fetch(new URL("/mcp", ORRERY_URL), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Connection: "close",
      ...(auth ? { Authorization: `Bearer ${(await readFile(process.env.ORRERY_API_KEY_FILE, "utf8")).trim()}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `${method} returned HTTP ${response.status}`);
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const message = JSON.parse(data ? data.slice(6) : body);
  assert.ok(!message.error, `${method}: ${message.error?.message}`);
  return message.result;
}
async function checkRemoteInbox() {
  const init = await mcpHttp("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "orrery-package-smoke", version: "1" },
  });
  assert.equal(init.serverInfo?.name, "orrery");
  const tools = await mcpHttp("tools/list", {}, { auth: true });
  assert.ok(tools.tools.some((tool) => tool.name === "list_projects"));
  async function call(tool, args) {
    const result = await mcpHttp("tools/call", { name: tool, arguments: args }, { auth: true });
    assert.ok(!result.isError, `remote ${tool} returned an error: ${JSON.stringify(result)}`);
    return result.structuredContent;
  }
  const { projects } = await call("list_projects", { workspaceId });
  assert.ok(projects.some((project) => project.id === projectId), "Devin Cloud remote MCP authenticated");
  const { issue } = await call("create_issue", {
    projectId, title: `Package smoke ${market} devin-cloud`, status: "todo",
  });
  const { runId } = await call("orrery_run_checkin", {
    event: "run_started", runKey: { harness: "devin", nativeSessionId: `smoke-devin-cloud-${market}` },
  });
  const { session } = await call("claim_issue", { issueId: issue.id, runId });
  const { question } = await call("ask_for_input", {
    issueId: issue.id, runId, question: "Which test color, blue or green?",
    proposedFallback: "Leave unchanged.",
  });
  await sleep(750);
  await api(`/api/questions/${question.id}/answer`, { answer: "green" });
  let observed;
  for (let attempt = 0; attempt < 10; attempt++) {
    const { questions } = await call("list_issue_questions", { issueId: issue.id });
    observed = questions.find((row) => row.id === question.id);
    if (observed?.status !== "open") break;
    await sleep(250);
  }
  assert.equal(observed?.status, "answered");
  assert.equal(observed.answer, "green");
  const planSteps = [
    { title: "Poll inbox reply", status: "done" },
    { title: "Record knowledge and review handoff", status: "now" },
    { title: "Close issue", status: "next" },
  ];
  const { session: progressed } = await call("report_progress", {
    issueId: issue.id,
    sessionId: session.id,
    summary: "Installed Devin Cloud remote MCP received green.",
    planSteps,
  });
  assert.deepEqual(progressed.planSteps, planSteps);
  assert.equal(progressed.stopRequested, false);

  const knowledgeToken = `smoke-${market}-v2`;
  const { entry: created } = await call("create_knowledge", {
    projectId,
    title: `Smoke knowledge ${knowledgeToken}`,
    body: `Verified V2 full-text search for ${knowledgeToken}.`,
    tags: ["smoke-test", "v2-contract"],
  });
  assert.deepEqual(created.tags, ["smoke-test", "v2-contract"]);
  const { entries: found } = await call("list_knowledge", {
    projectId,
    q: knowledgeToken,
    tags: ["smoke-test", "v2-contract"],
  });
  assert.ok(found.some((row) => row.id === created.id), "list_knowledge matched FTS query and AND tags");
  const { entry: bodyOnlyUpdate } = await call("update_knowledge", {
    entryId: created.id,
    body: `Updated body for ${knowledgeToken}.`,
  });
  assert.deepEqual(bodyOnlyUpdate.tags, ["smoke-test", "v2-contract"],
    "omitting tags on update_knowledge must preserve existing tags");
  const { entry: retagged } = await call("update_knowledge", {
    entryId: created.id,
    tags: ["smoke-test", "v2-updated"],
  });
  assert.deepEqual(retagged.tags, ["smoke-test", "v2-updated"]);

  const body = "Installed Devin Cloud remote MCP received green.";
  await call("update_issue", { issueId: issue.id, body });
  await call("stop_session", { issueId: issue.id, sessionId: session.id, outcome: "review" });
  const sentBack = await api(`/api/issues/${issue.id}/send-back`, {
    body: "Smoke check: verify atomic send-back transitions review to todo.",
  });
  assert.equal(sentBack.status, "todo", "send-back from review must move atomically to todo");
  assert.equal(sentBack.closedAt, null);
  const { session: reclaimed } = await call("claim_issue", { issueId: issue.id, runId });
  await call("stop_session", { issueId: issue.id, sessionId: reclaimed.id, outcome: "done" });
  await call("orrery_run_checkin", { event: "run_ended", runKey: null, runId });
  const { issue: final } = await call("get_issue", { issueId: issue.id });
  assert.equal(final.status, "done");
  assert.equal(final.needsInput, false);
  assert.equal(final.body, body);
  console.log("Devin Cloud remote MCP authenticated and completed a polled inbox reply.");
}
async function checkHookArtifact({ harness, script, args = [], nativeSessionId, payloads }) {
  for (const { payload, stdout } of payloads) {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: work,
      env: bridgeEnv(),
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 0, `${harness} hook artifact failed: ${result.stderr}`);
    if (stdout !== undefined) assert.equal(result.stdout.trim(), stdout);
  }
  const run = await runStatus(harness, nativeSessionId);
  assert.equal(run?.status, "ended", `${harness} hook artifact lifecycle was stored`);
}

let cookie;
async function api(path, body, attempt = 0) {
  try {
    const response = await fetch(new URL(path, ORRERY_URL), {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Connection: "close", ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(response.ok, `${path} returned HTTP ${response.status}`);
    if (response.headers.has("set-cookie")) cookie = response.headers.get("set-cookie").split(";", 1)[0];
    return response.json();
  } catch (error) {
    if (attempt < 2 && /socket|fetch failed|other side closed/i.test(`${error.cause?.code} ${error.message}`)) {
      await sleep(100);
      return api(path, body, attempt + 1);
    }
    throw error;
  }
}

async function checkCodexMcp() {
  const child = spawn("codex", ["app-server", ...codexPluginOverrides], {
    cwd: work,
    stdio: ["pipe", "pipe", "ignore"],
    signal: AbortSignal.timeout(100_000),
  });
  child.on("error", () => {}); // Closing stdout causes the outstanding RPC assertion to fail.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function rpc(method, params) {
    const id = ++sequence;
    send({ id, method, params });
    for (;;) {
      const next = await lines.next();
      assert.equal(next.done, false, `Codex app-server stopped during ${method}`);
      const event = JSON.parse(next.value);
      if (event.id !== id || event.method) continue;
      assert.ok(!event.error, `Codex app-server ${method}: ${event.error?.message}`);
      return event.result;
    }
  }
  try {
    await rpc("initialize", { clientInfo: { name: "orrery-package-smoke", version: "1" },
      capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const { thread } = await rpc("thread/start", { cwd: work, ephemeral: true, sandbox: "read-only" });
    async function call(tool, args) {
      const result = await rpc("mcpServer/tool/call", {
        threadId: thread.id, server: "orrery", tool, arguments: args,
      });
      assert.ok(!result.isError, `Bundled Codex tool ${tool} returned an error`);
      return result.structuredContent;
    }
    const { projects } = await call("list_projects", { workspaceId });
    assert.ok(projects.some((project) => project.id === projectId), "Installed Codex MCP authenticated");
    const { issue } = await call("create_issue", { projectId, title: `Package smoke ${market}`, status: "todo" });
    const { runId } = await call("orrery_run_checkin", {
      event: "run_started", runKey: { harness: "codex", nativeSessionId: thread.id },
    });
    const { session } = await call("claim_issue", { issueId: issue.id, runId });
    const { question } = await call("ask_for_input", {
      issueId: issue.id, runId, question: "Which test color, blue or green?", proposedFallback: "Leave unchanged.",
    });
    assert.equal(question.status, "open");
    const waiting = call("orrery_wait_for_input", {
      issueId: issue.id, questionId: question.id, runId, sessionId: session.id,
    });
    const [humanAnswer, observed] = await Promise.all([
      sleep(1000).then(() => api(`/api/questions/${question.id}/answer`, { answer: "green" })),
      waiting,
    ]);
    assert.ok(humanAnswer.answeredByHumanId);
    assert.equal(observed.question.status, "answered");
    assert.equal(observed.question.answer, "green");
    const { resume } = await call("resume_work_session", { issueId: issue.id, runId });
    assert.equal(resume.session.id, session.id);
    await call("update_issue", { issueId: issue.id, body: "Installed plugin received green." });
    await call("stop_session", { issueId: issue.id, sessionId: session.id, outcome: "done" });
    const final = (await call("get_issue", { issueId: issue.id })).issue;
    assert.equal(final.status, "done");
    assert.equal(final.needsInput, false);
    assert.equal(final.body, "Installed plugin received green.");
    await call("orrery_run_checkin", { event: "run_ended", runKey: null, runId });
    console.log("Codex package authenticated, received a human reply, and completed its original claim.");
    mark("codex", { install: "pass", mcp: "pass", inbox: "pass" });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function checkCodexHooks() {
  const events = parseLines(cli("codex", ["-a", "never", "-s", "read-only", ...codexPluginOverrides,
    "exec", "--ephemeral", "--json", "--skip-git-repo-check", "--dangerously-bypass-hook-trust",
    "Reply with OK. Do not call any tools."], { ...process.env, ORRERY_HOOK_TRACE: trace }));
  const thread = events.find((event) => event.type === "thread.started").thread_id;
  const reports = parseLines(await readFile(trace, "utf8"));
  assert.deepEqual(new Set(reports.filter((row) => row.accepted && row.nativeSessionId === thread)
    .map((row) => row.event)), new Set(["run_started", "run_heartbeat", "run_ended"]));
  console.log("Codex start, heartbeat, and end hooks reached Orrery.");
  mark("codex", { lifecycle: "pass" });
}

async function checkClaude() {
  const name = "mcp__plugin_orrery_orrery__list_projects";
  const result = cliResult("claude", ["-p",
    `Call only ${name} for workspace ${workspaceId}. Then report the project names.`,
    "--settings", claudePluginOverrides,
    "--output-format", "stream-json", "--verbose", "--tools", "", "--allowedTools", name]);
  const events = parseLines(result.stdout);
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  assert.ok(init, `Claude Code did not initialize: ${result.stderr || `exit ${result.status}`}`);
  assert.ok(init.plugins.some((entry) => entry.source === plugin),
    `Claude Code did not load ${plugin}`);
  const server = init.mcp_servers.find((entry) => entry.name === "plugin:orrery:orrery");
  assert.equal(server?.status, "connected", "Installed Claude Code MCP server connected");
  mark("claude-code", { install: "pass", mcp: "pass" });

  const inventory = await api(`/api/workspaces/${workspaceId}/runs`);
  const run = (Array.isArray(inventory) ? inventory : inventory.runs)
    .find((row) => row.harness === "claude-code" && row.nativeSessionId === init.session_id);
  assert.equal(run?.status, "ended", "Claude Code lifecycle was stored");
  mark("claude-code", { lifecycle: "pass" });

  if (result.status !== 0) {
    const outcome = events.find((event) => event.type === "result");
    assert.equal(outcome?.is_error, true,
      `Claude Code failed without a provider error (exit ${result.status}): ${result.stderr}`);
    console.log("Claude Code MCP registered and lifecycle reported; model call blocked by the active account.");
    return;
  }

  const content = events.flatMap((event) => event.message?.content ?? []);
  const call = content.find((block) => block.type === "tool_use" && block.name === name);
  const toolResult = content.find((block) => block.type === "tool_result" && block.tool_use_id === call?.id);
  assert.ok(toolResult && !toolResult.is_error, "Expected successful tool call through installed Claude Code plugin");
  const projects = JSON.parse(typeof toolResult.content === "string" ? toolResult.content : toolResult.content[0].text).projects;
  assert.ok(projects.some((project) => project.id === projectId), "Installed Claude Code MCP authenticated");
  console.log("Claude Code package authenticated and reported an ended run.");
}

async function checkAntigravity() {
  if (!cliUsable("antigravity", "antigravity")) {
    const root = join(repoRoot, "harnesses", "antigravity");
    const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    const mcp = JSON.parse(await readFile(join(root, "mcp_config.json"), "utf8"));
    const hooks = JSON.parse(await readFile(join(root, "hooks.json"), "utf8"));
    assert.equal(manifest.name, "orrery");
    assert.equal(mcp.mcpServers.orrery.args[0], "${PLUGIN_ROOT}/scripts/mcp-stdio.mjs");
    assert.equal(mcp.mcpServers.orrery.tools.orrery_wait_for_input.eager, true);
    assert.match(hooks.orrery.PreToolUse[0].hooks[0].command, /--stdout=decision-allow/);
    assert.match(hooks.orrery.Stop[0].command, /--stdout=empty-json/);
    const nativeSessionId = `smoke-antigravity-${market}`;
    await checkHookArtifact({
      harness: "antigravity",
      script: join(root, "scripts", "report-hook.mjs"),
      args: ["--stdout=empty-json"],
      nativeSessionId,
      payloads: [
        { payload: { conversationId: nativeSessionId, hookEventName: "SessionStart" }, stdout: "{}" },
        { payload: { conversationId: nativeSessionId, hookEventName: "Stop", fullyIdle: true }, stdout: "{}" },
      ],
    });
    mark("antigravity", { install: "package", mcp: "artifact", lifecycle: "artifact" });
    console.log("Antigravity package validated and its hook artifact reported an ended run; the CLI was not installed or touched.");
    return;
  }
  const root = join(repoRoot, "harnesses", "antigravity");
  cli("antigravity", ["plugin", "validate", "--strict", root]);
  cli("antigravity", ["plugin", "install", root]);
  cleanupHooks.push(() => cli("antigravity", ["plugin", "uninstall", "orrery"]));
  const installed = JSON.parse(cli("antigravity", ["plugin", "list", "--json"]));
  const entry = installed.find((item) => item.name === "orrery" && item.enabled);
  assert.ok(entry, "Antigravity installed the Orrery plugin");
  assert.ok(entry.mcpServers.includes("orrery"), "Antigravity registered Orrery's MCP server");
  mark("antigravity", { install: "pass" });

  const hooks = join(dir, "antigravity-hooks.jsonl");
  const result = cliResult("antigravity", ["-p",
    `Call the Orrery MCP tool list_projects for workspace ${workspaceId}. Then report the project names.`,
    "--output-format", "stream-json", "--dangerously-skip-permissions",
  ], { ...process.env, ORRERY_HOOK_TRACE: hooks });
  const events = parseLines(result.stdout);
  const init = events.find((event) => event.event === "init");
  assert.ok(init, `Antigravity did not initialize: ${result.stderr || `exit ${result.status}`}`);
  const reports = await parseTrace(hooks);
  const delivered = deliveredEvents(reports, init.conversation_id);

  if (result.status === 0) {
    const call = events.find((event) => event.event === "step_update"
      && event.step_update?.tool_name === "call_mcp_tool"
      && event.step_update?.state === "DONE"
      && event.step_update?.tool_info?.parameters?.ServerName === "orrery_orrery");
    assert.ok(call, "Antigravity called the installed Orrery MCP server");
    const projects = JSON.parse(call.step_update.tool_info.output).projects;
    assert.ok(projects.some((project) => project.id === projectId), "Installed Antigravity MCP authenticated");
    assert.ok(delivered.has("run_started") && delivered.has("run_heartbeat") && delivered.has("run_ended"),
      "Antigravity delivered start, heartbeat, and end hooks");
    mark("antigravity", { mcp: "pass", lifecycle: "pass" });
    console.log("Antigravity package authenticated, reported lifecycle, and completed an MCP call.");
    return;
  }

  const failure = events.find((event) => event.event === "result")?.result;
  assert.ok(providerBlocked(`${failure?.error} ${result.stderr}`),
    `Antigravity failed outside provider limits: ${failure?.error || result.stderr}`);
  if (delivered.has("run_started") && delivered.has("run_ended")) {
    mark("antigravity", { lifecycle: "pass" });
  } else {
    const nativeSessionId = `smoke-antigravity-${market}`;
    await checkHookArtifact({
      harness: "antigravity",
      script: join(root, "scripts", "report-hook.mjs"),
      args: ["--stdout=empty-json"],
      nativeSessionId,
      payloads: [
        { payload: { conversationId: nativeSessionId, hookEventName: "SessionStart" }, stdout: "{}" },
        { payload: { conversationId: nativeSessionId, hookEventName: "Stop", fullyIdle: true }, stdout: "{}" },
      ],
    });
    mark("antigravity", { lifecycle: "artifact" });
  }
  mark("antigravity", { mcp: "registration" });
  console.log("Antigravity plugin installed and MCP registered; the model call was blocked by provider quota.");
}

async function checkDevin() {
  if (!devinUsable()) {
    const root = join(repoRoot, "harnesses", "devin");
    const manifest = JSON.parse(await readFile(join(root, ".devin-plugin/plugin.json"), "utf8"));
    const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    const hooks = JSON.parse(await readFile(join(root, "hooks.json"), "utf8"));
    assert.equal(manifest.name, "orrery");
    assert.deepEqual(manifest.platforms, ["local"]);
    assert.equal(mcp.mcpServers.orrery.args[0], "${PLUGIN_ROOT}/scripts/mcp-stdio.mjs");
    assert.match(hooks.SessionStart[0].hooks[0].command, /--stdout=none/);
    assert.match(hooks.SessionEnd[0].hooks[0].command, /--stdout=none/);
    const nativeSessionId = `smoke-devin-${market}`;
    await checkHookArtifact({
      harness: "devin",
      script: join(root, "scripts", "report-hook.mjs"),
      args: ["--stdout=none"],
      nativeSessionId,
      payloads: [
        { payload: { hook_event_name: "SessionStart", session_id: nativeSessionId } },
        { payload: { hook_event_name: "SessionEnd", session_id: nativeSessionId } },
      ],
    });
    mark("devin", { install: "package", mcp: "artifact", lifecycle: "artifact" });
    console.log("Devin package validated and its hook artifact reported an ended run; the CLI was not installed or touched.");
    return;
  }
  const root = join(repoRoot, "harnesses", "devin");
  cli("devin", ["plugins", "install", "--local", "-y", root]);
  cleanupHooks.push(() => cli("devin", ["plugins", "remove", "orrery"]));
  const info = cli("devin", ["plugins", "info", "orrery"]);
  assert.match(info, /MCP servers/i, "Devin loaded Orrery's MCP server");
  assert.match(info, /• orrery/, "Devin registered the Orrery MCP server");
  assert.match(info, /Hooks/i, "Devin loaded Orrery's lifecycle hooks");
  mark("devin", { install: "pass" });

  const config = join(dir, "devin-config.json");
  await writeFile(config, JSON.stringify({ version: 1, permissions: { allow: ["mcp__orrery__*"] } }));
  const result = cliResult("devin", ["-p",
    `Call the Orrery MCP tool list_projects for workspace ${workspaceId}. Then report the project names.`,
    "--config", config, "--permission-mode", "dangerous", "--respect-workspace-trust", "false",
  ]);
  if (result.status === 0) {
    assert.ok(result.stdout.includes(projectId) || result.stdout.includes("Installed plugin smoke"),
      "Installed Devin MCP authenticated");
    mark("devin", { mcp: "pass" });
  } else {
    assert.ok(providerBlocked(`${result.stderr} ${result.stdout}`),
      `Devin failed outside provider limits: ${result.stderr || `exit ${result.status}`}`);
    mark("devin", { mcp: "registration" });
    console.log("Devin plugin installed and MCP registered; the model call was blocked by provider limits.");
  }
  const nativeSessionId = `smoke-devin-${market}`;
  await checkHookArtifact({
    harness: "devin",
    script: join(root, "scripts", "report-hook.mjs"),
    args: ["--stdout=none"],
    nativeSessionId,
    payloads: [
      { payload: { hook_event_name: "SessionStart", session_id: nativeSessionId } },
      { payload: { hook_event_name: "SessionEnd", session_id: nativeSessionId } },
    ],
  });
  mark("devin", { lifecycle: "artifact" });
  console.log(`Devin plugin installed; hook artifact reported an ended run${coverage.get("devin")?.mcp === "pass" ? " and the installed MCP authenticated" : " (model call blocked by provider limits)"}.`);
}

async function checkGemini() {
  console.log("Checking Gemini CLI extension...");
  if (!cliUsable("gemini", "gemini")) {
    const root = join(repoRoot, "harnesses", "gemini-cli");
    const manifest = JSON.parse(await readFile(join(root, "gemini-extension.json"), "utf8"));
    const hooks = JSON.parse(await readFile(join(root, "hooks/hooks.json"), "utf8"));
    assert.equal(manifest.name, "orrery");
    assert.equal(manifest.mcpServers.orrery.args[0], "${extensionPath}/scripts/mcp-stdio.mjs");
    assert.equal(manifest.mcpServers.orrery.env.ORRERY_URL, "$ORRERY_URL");
    assert.ok(manifest.settings.some((setting) => setting.envVar === "ORRERY_URL"));
    assert.match(hooks.hooks.SessionStart[0].hooks[0].command, /--stdout=empty-json/);
    assert.match(hooks.hooks.SessionEnd[0].hooks[0].command, /--stdout=empty-json/);
    const nativeSessionId = `smoke-gemini-${market}`;
    await checkHookArtifact({
      harness: "gemini-cli",
      script: join(root, "scripts", "report-hook.mjs"),
      args: ["--stdout=empty-json"],
      nativeSessionId,
      payloads: [
        { payload: { hook_event_name: "SessionStart", session_id: nativeSessionId }, stdout: "{}" },
        { payload: { hook_event_name: "SessionEnd", session_id: nativeSessionId }, stdout: "{}" },
      ],
    });
    mark("gemini-cli", { install: "package", mcp: "artifact", lifecycle: "artifact" });
    console.log("Gemini CLI extension validated and its hook artifact reported an ended run; the CLI was not installed or touched.");
    return;
  }
  const root = join(repoRoot, "harnesses", "gemini-cli");
  cli("gemini", ["extensions", "validate", root]);
  cli("gemini", ["extensions", "install", root, "--consent", "--skip-settings"]);
  cleanupHooks.push(() => cli("gemini", ["extensions", "uninstall", "orrery"]));
  const listed = cliResult("gemini", ["extensions", "list"]);
  assert.match(`${listed.stdout}${listed.stderr}`, /orrery/, "Gemini CLI installed the Orrery extension");
  const mcpListed = cliResult("gemini", ["mcp", "list"]);
  assert.match(`${mcpListed.stdout}${mcpListed.stderr}`, /orrery.*Connected/s, "Installed Gemini extension MCP connected");
  mark("gemini-cli", { install: "pass", mcp: "registration" });

  const hooks = join(dir, "gemini-hooks.jsonl");
  const result = cliResult("gemini", ["-p", "Reply with OK only.", "--output-format", "json", "--yolo", "--skip-trust"],
    { ...process.env, ORRERY_HOOK_TRACE: hooks });
  const reports = await parseTrace(hooks);
  const delivered = new Set(reports.filter((row) => row.accepted).map((row) => row.event));
  assert.ok(delivered.has("run_started") && delivered.has("run_ended"),
    "Gemini CLI delivered start and end hooks");
  mark("gemini-cli", { lifecycle: "pass" });
  console.log(`Gemini CLI extension installed, MCP registration connected, and lifecycle delivered${result.status === 0 ? "" : " (model call blocked by the active account)"}.`);
}

async function checkCursor() {
  console.log("Checking Cursor plugin manifest and hook artifact...");
  const root = join(repoRoot, "harnesses", "cursor");
  const manifest = JSON.parse(await readFile(join(root, ".cursor-plugin/plugin.json"), "utf8"));
  const mcp = JSON.parse(await readFile(join(root, "mcp.json"), "utf8"));
  const hooks = JSON.parse(await readFile(join(root, "hooks/hooks.json"), "utf8"));
  assert.equal(manifest.name, "orrery");
  assert.equal(mcp.mcpServers.orrery.args[0], "${CURSOR_PLUGIN_ROOT}/scripts/mcp-stdio.mjs");
  assert.match(hooks.hooks.preToolUse[0].command, /--stdout=permission-allow/);
  assert.match(hooks.hooks.sessionStart[0].command, /--stdout=empty-json/);
  const nativeSessionId = `smoke-cursor-${market}`;
  await checkHookArtifact({
    harness: "cursor",
    script: join(root, "scripts", "report-hook.mjs"),
    args: ["--stdout=empty-json"],
    nativeSessionId,
    payloads: [
      { payload: { hook_event_name: "sessionStart", conversation_id: nativeSessionId,
        model_id: "cursor-package-smoke", cursor_version: "package-smoke" }, stdout: "{}" },
      { payload: { hook_event_name: "sessionEnd", conversation_id: nativeSessionId }, stdout: "{}" },
    ],
  });
  mark("cursor", { install: "package", mcp: "artifact", lifecycle: "artifact" });
  console.log("Cursor plugin manifest validated and the installed hook artifact reported an ended run; no cursor-agent login was used.");
}

async function checkDevinCloud() {
  console.log("Checking Devin Cloud remote MCP...");
  if (!devinUsable()) {
    const root = join(repoRoot, "harnesses", "devin-cloud");
    const manifest = JSON.parse(await readFile(join(root, ".devin-plugin/plugin.json"), "utf8"));
    const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    const skill = await readFile(join(root, "skills", "orrery-workflow", "SKILL.md"), "utf8");
    assert.equal(manifest.name, "orrery-cloud");
    assert.deepEqual(manifest.platforms, ["cloud"]);
    assert.equal(mcp.mcpServers.orrery.url, "${ORRERY_URL}/mcp");
    assert.equal(mcp.mcpServers.orrery.headers.Authorization, "Bearer ${ORRERY_TOKEN}");
    assert.match(skill, /orrery_run_checkin/);
    await checkRemoteInbox();
    mark("devin-cloud", { install: "package", mcp: "pass", inbox: "pass", lifecycle: "explicit" });
    console.log("Devin Cloud package validated and its remote MCP completed a check-in workflow; the CLI was not installed or touched.");
    return;
  }
  const root = join(repoRoot, "harnesses", "devin-cloud");
  cli("devin", ["plugins", "install", "--local", "-y", root]);
  cleanupHooks.push(() => cli("devin", ["plugins", "remove", "orrery-cloud"]));
  const info = cli("devin", ["plugins", "info", "orrery-cloud"]);
  assert.match(info, /orrery-workflow/, "Devin Cloud installed the Orrery workflow skill");
  assert.match(info, /\$\{ORRERY_URL\}\/mcp/, "Devin Cloud declared the remote MCP endpoint");
  await checkRemoteInbox();
  mark("devin-cloud", { install: "pass", mcp: "pass", inbox: "pass", lifecycle: "explicit" });
  console.log("Devin Cloud package installed and its remote MCP completed a check-in workflow.");
}

const cleanup = [];
try {
  await mkdir(work);
  for (const file of [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"]) {
    const config = JSON.parse(await readFile(file, "utf8"));
    const target = join(dir, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ ...config, name: market }));
  }
  await cp("harnesses", join(dir, "harnesses"), { recursive: true });
  await api("/api/auth/login", human);
  cli("codex", ["plugin", "marketplace", "add", dir]);
  cleanup.push(["codex", ["plugin", "marketplace", "remove", market]]);
  cli("codex", ["plugin", "add", plugin]);
  cleanup.push(["codex", ["plugin", "remove", plugin]]);
  mark("codex", { install: "pass" });
  await checkCodexMcp();
  await checkCodexHooks();

  cli("claude", ["plugin", "marketplace", "add", dir]);
  cleanup.push(["claude", ["plugin", "marketplace", "remove", market]]);
  cli("claude", ["plugin", "install", plugin]);
  cleanup.push(["claude", ["plugin", "uninstall", plugin]]);
  const installedPlugins = JSON.parse(await readFile(join(homedir(), ".claude/plugins/installed_plugins.json"), "utf8"));
  const claudeInstall = installedPlugins.plugins[plugin]?.[0];
  assert.ok(claudeInstall, "Claude Code recorded the installed Orrery plugin");
  claudeBridge = join(claudeInstall.installPath, "scripts", "mcp-stdio.mjs");
  await checkClaude();

  await checkAntigravity();
  await checkDevin();
  await checkGemini();
  await checkCursor();
  await checkDevinCloud();

  const bridgePathFor = (harness, installedPath, sourcePath) =>
    coverage.get(harness)?.install === "pass" ? installedPath : sourcePath;
  const bridges = [
    ["claude-code", claudeBridge],
    ["antigravity", bridgePathFor("antigravity",
      join(homedir(), ".gemini", "config", "plugins", "orrery", "scripts", "mcp-stdio.mjs"),
      join(repoRoot, "harnesses", "antigravity", "scripts", "mcp-stdio.mjs"))],
    ["cursor", join(repoRoot, "harnesses", "cursor", "scripts", "mcp-stdio.mjs")],
    ["devin", join(repoRoot, "harnesses", "devin", "scripts", "mcp-stdio.mjs")],
    ["gemini-cli", bridgePathFor("gemini-cli",
      join(homedir(), ".gemini", "extensions", "orrery", "scripts", "mcp-stdio.mjs"),
      join(repoRoot, "harnesses", "gemini-cli", "scripts", "mcp-stdio.mjs"))],
  ];
  for (const [harness, bridgePath] of bridges) {
    const install = coverage.get(harness)?.install;
    if (install !== "pass" && install !== "package") continue;
    console.log(`Checking ${harness} installed bridge inbox...`);
    await checkBridgeInbox({ harness, bridgePath, label: harness });
    mark(harness, { inbox: "pass" });
  }
} finally {
  for (const hook of cleanupHooks.reverse()) {
    try {
      hook();
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
  for (const [command, args] of cleanup.reverse()) {
    try {
      cli(command, args);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
  await rm(dir, { recursive: true, force: true });
}

const dimensions = ["install", "mcp", "lifecycle", "inbox"];
console.log("\nInstalled-package coverage");
for (const [harness, checks] of coverage) {
  const cells = dimensions.map((dimension) => `${dimension}=${checks[dimension] ?? "-"}`);
  console.log(`  ${harness.padEnd(14)} ${cells.join(" ")}`);
}
