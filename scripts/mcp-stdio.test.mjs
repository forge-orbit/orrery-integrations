// Seam 1: packaged MCP subprocess contract.
//
// Spawns each Bridge Integration's real packaged MCP command from its own
// `.mcp.json`, with its own path variable expanded and its own working
// directory, against a loopback mock Orrery server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const credential = "integration-test-agent-key";
const diskCredential = "integration-test-disk-key";
const BRIDGE_INTEGRATIONS = ["claude-code", "codex"];

function harnessRoot(harness) {
  return fileURLToPath(new URL(`../harnesses/${harness}/`, import.meta.url));
}

function expandPathVariables(value, root) {
  return value.replace(/\$\{[A-Z_]*PLUGIN_ROOT\}/g, root);
}

/** A loopback Orrery `/mcp` stand-in that records every request it receives. */
async function startOrrery(t, handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    requests.push({ url: request.url, headers: request.headers, rpc });
    let result;
    try {
      result = handler(rpc, request.headers);
    } catch (error) {
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: error.message } }));
      return;
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(payload);
    } else {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`event: message\r\ndata: ${payload}\r\n\r\n`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

/** Spawn the packaged MCP command exactly as the harness manifest declares it. */
async function spawnBridge(t, harness, env) {
  const root = harnessRoot(harness);
  const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")).mcpServers.orrery;
  const args = config.args.map((arg) => expandPathVariables(arg, root.replace(/\/$/, "")));
  const child = spawn(config.command, args, {
    cwd: join(root, config.cwd ?? "."),
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method, params = {}) => {
    const currentId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: currentId, method, params }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, "packaged MCP command should return a response");
    const result = JSON.parse(line.value);
    assert.equal(result.id, currentId);
    return result;
  };
  return { call, child };
}

/** A temporary config directory with a config.json and a separate key file. */
async function configFixture(t, baseUrl, subpath = "") {
  const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "keys"), { recursive: true });
  const keyFile = join(dir, "keys", "agent.key");
  await writeFile(keyFile, `${diskCredential}\n`, { mode: 0o600 });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({
    version: 1,
    url: `${baseUrl}${subpath}`,
    apiKeyFile: "keys/agent.key",
  }));
  return { dir, configFile, keyFile };
}

const noopHandler = (rpc) => {
  if (rpc.method === "initialize") return { protocolVersion: "2025-06-18" };
  if (rpc.method === "tools/list") return { tools: [{ name: "list_projects" }] };
  return { content: [], structuredContent: { projects: [{ id: "project" }] } };
};

for (const harness of BRIDGE_INTEGRATIONS) {
  test(`${harness} packaged transport authenticates from the environment only`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, (rpc, headers) => {
        if (rpc.method === "initialize") return { protocolVersion: "2025-06-18" };
        assert.equal(headers["mcp-protocol-version"], "2025-06-18");
        if (rpc.method === "tools/list") return { tools: [{ name: "list_projects" }] };
        assert.equal(rpc.params.name, "list_projects");
        assert.deepEqual(rpc.params.arguments, { workspaceId: "workspace" });
        return { content: [], structuredContent: { projects: [{ id: "project" }] } };
      });
      // A readable config file is present but must be ignored entirely.
      const { configFile } = await configFixture(t, "http://127.0.0.1:1");
      const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-key-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const keyFile = join(dir, "agent.key");
      await writeFile(keyFile, credential + "\n", { mode: 0o600 });

      const { call } = await spawnBridge(t, harness, {
        ORRERY_URL: baseUrl,
        ORRERY_API_KEY_FILE: keyFile,
        ORRERY_CONFIG_FILE: configFile,
      });

      assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
      assert.deepEqual((await call("tools/list")).result.tools.map(({ name }) => name),
        ["list_projects", "orrery_wait_for_input"]);
      const result = await call("tools/call", {
        name: "list_projects",
        arguments: { workspaceId: "workspace" },
      });
      assert.deepEqual(result.result.structuredContent, { projects: [{ id: "project" }] });
      assert.equal(requests.length, 3);
      for (const request of requests) {
        assert.equal(request.url, "/mcp");
        assert.equal(request.headers.authorization, `Bearer ${credential}`);
      }
    });

  test(`${harness} packaged transport authenticates from config.json when no ORRERY_* variable is set`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { configFile } = await configFixture(t, baseUrl);

      const { call } = await spawnBridge(t, harness, { ORRERY_CONFIG_FILE: configFile });

      assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
      const result = await call("tools/call", {
        name: "list_projects",
        arguments: { workspaceId: "workspace" },
      });
      assert.deepEqual(result.result.structuredContent, { projects: [{ id: "project" }] });
      for (const request of requests) {
        assert.equal(request.headers.authorization, `Bearer ${diskCredential}`);
      }
    });

  test(`${harness} packaged transport preserves a reverse-proxied subpath from config.json`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { configFile } = await configFixture(t, baseUrl, "/orrery");

      const { call } = await spawnBridge(t, harness, { ORRERY_CONFIG_FILE: configFile });

      assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
      assert.deepEqual(requests.map((request) => request.url), ["/orrery/mcp"]);
    });

  test(`${harness} packaged transport refuses an HTTP redirect`,
    { timeout: 10_000 }, async (t) => {
      const seen = [];
      const server = createServer((request, response) => {
        seen.push(request.url);
        response.writeHead(302, { location: "http://127.0.0.1:1/redirected" });
        response.end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const { call } = await spawnBridge(t, harness, {
        ORRERY_URL: `http://127.0.0.1:${server.address().port}`,
        ORRERY_API_KEY: credential,
      });
      const response = await call("initialize");
      assert.equal(response.error?.code, -32000);
      assert.match(response.error?.message ?? "", /Could not reach Orrery MCP/);
      assert.deepEqual(seen, ["/mcp"], "the 302 must never be followed");
    });

  test(`${harness} packaged transport rejects a partial env Credential Source instead of borrowing config.json`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { configFile } = await configFixture(t, baseUrl);

      for (const env of [
        { ORRERY_URL: baseUrl },
        { ORRERY_API_KEY: credential },
        { ORRERY_AGENT_KEY: credential },
      ]) {
        const { call } = await spawnBridge(t, harness, { ...env, ORRERY_CONFIG_FILE: configFile });
        const response = await call("initialize");
        assert.match(response.error?.message ?? "", /never combined with/);
        assert.match(response.error?.message ?? "", /Set ORRERY_(URL|API_KEY)/);
      }
      assert.equal(requests.length, 0, "no credential may reach Orrery from a mixed source");
    });

  test(`${harness} packaged transport reports an actionable error when unconfigured`,
    { timeout: 10_000 }, async (t) => {
      const { requests } = await startOrrery(t, noopHandler);
      const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-empty-"));
      t.after(() => rm(dir, { recursive: true, force: true }));

      const { call } = await spawnBridge(t, harness, {
        ORRERY_CONFIG_FILE: join(dir, "config.json"),
      });
      const response = await call("initialize");
      assert.equal(response.error?.code, -32000);
      assert.match(response.error?.message ?? "", /Orrery is not configured/);
      assert.match(response.error?.message ?? "", /Set ORRERY_URL/);
      assert.match(response.error?.message ?? "", /config\.json/);
      assert.equal(requests.length, 0, "an unconfigured bridge must not default to localhost");
    });

  test(`${harness} wait_for_input renews the claim when leaseExpiresAt is missing or unparseable`,
    { timeout: 20_000 }, async (t) => {
      for (const leaseExpiresAt of [undefined, "not-a-date"]) {
        const calls = [];
        const { baseUrl } = await startOrrery(t, (rpc) => {
          const { name, arguments: args } = rpc.params;
          calls.push(name);
          assert.equal(args.issueId, "issue");
          if (name === "list_issue_questions") {
            const answered = calls.includes("renew_claim");
            return {
              structuredContent: {
                questions: [{
                  id: "question",
                  runId: "run",
                  status: answered ? "answered" : "open",
                  answer: answered ? "yes" : null,
                }],
              },
            };
          }
          if (name === "resume_work_session") {
            const session = { id: "session", stopRequested: false };
            if (leaseExpiresAt !== undefined) session.leaseExpiresAt = leaseExpiresAt;
            return { structuredContent: { resume: { disposition: "active", session } } };
          }
          assert.equal(name, "renew_claim");
          assert.equal(args.sessionId, "session");
          return { structuredContent: { session: { id: "session", stopRequested: false } } };
        });
        const { call } = await spawnBridge(t, harness, {
          ORRERY_URL: baseUrl,
          ORRERY_API_KEY: credential,
        });
        const result = await call("tools/call", {
          name: "orrery_wait_for_input",
          arguments: { issueId: "issue", questionId: "question", runId: "run", sessionId: "session" },
        });
        assert.deepEqual(calls, ["list_issue_questions", "resume_work_session", "renew_claim", "list_issue_questions"],
          `leaseExpiresAt=${String(leaseExpiresAt)}`);
        assert.equal(result.result.structuredContent.question.answer, "yes");
      }
    });
}

test("the installed wait tool renews only the matching claim and returns the inbox answer",
  { timeout: 10_000 }, async (t) => {
    const calls = [];
    const { baseUrl } = await startOrrery(t, (rpc) => {
      const { name, arguments: args } = rpc.params;
      calls.push(name);
      assert.equal(args.issueId, "issue");
      let structuredContent;
      if (name === "list_issue_questions") {
        const answered = calls.includes("renew_claim");
        structuredContent = {
          questions: [
            { id: "different", runId: "other", status: "answered", answer: "wrong" },
            { id: "question", runId: "run", status: answered ? "answered" : "open", answer: answered ? "green" : null },
          ],
        };
      } else if (name === "resume_work_session") {
        assert.equal(args.runId, "run");
        structuredContent = {
          resume: {
            disposition: "active",
            session: { id: "session", leaseExpiresAt: new Date(Date.now() + 20_000).toISOString() },
          },
        };
      } else {
        assert.equal(name, "renew_claim");
        assert.equal(args.sessionId, "session");
        structuredContent = { session: { id: "session", stopRequested: false } };
      }
      return { structuredContent };
    });
    const { call } = await spawnBridge(t, "codex", {
      ORRERY_URL: baseUrl,
      ORRERY_AGENT_KEY: credential,
    });

    const result = await call("tools/call", {
      name: "orrery_wait_for_input",
      arguments: { issueId: "issue", questionId: "question", runId: "run", sessionId: "session" },
    });
    assert.deepEqual(calls, ["list_issue_questions", "resume_work_session", "renew_claim", "list_issue_questions"]);
    assert.equal(result.result.structuredContent.question.answer, "green");
  });

test("a fresh lease is left alone, so the wait tool does not renew unnecessarily",
  { timeout: 10_000 }, async (t) => {
    const calls = [];
    const { baseUrl } = await startOrrery(t, (rpc) => {
      const { name } = rpc.params;
      calls.push(name);
      if (name === "list_issue_questions") {
        return { structuredContent: { questions: [{ id: "question", runId: "run", status: "answered", answer: "done" }] } };
      }
      return {
        structuredContent: {
          resume: {
            disposition: "active",
            session: { id: "session", leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() },
          },
        },
      };
    });
    const { call } = await spawnBridge(t, "claude-code", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
    });
    const result = await call("tools/call", {
      name: "orrery_wait_for_input",
      arguments: { issueId: "issue", questionId: "question", runId: "run", sessionId: "session" },
    });
    assert.deepEqual(calls, ["list_issue_questions"]);
    assert.equal(result.result.structuredContent.question.answer, "done");
  });
