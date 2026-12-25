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
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const credential = "integration-test-agent-key";
const diskCredential = "integration-test-disk-key";
const BRIDGE_INTEGRATIONS = [
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "devin",
  "gemini-cli",
];
/** Each harness's own MCP config file name inside its Integration root. */
const MCP_CONFIG_FILES = {
  antigravity: "mcp_config.json",
  "claude-code": ".mcp.json",
  codex: ".mcp.json",
  cursor: "mcp.json",
  devin: ".mcp.json",
  "gemini-cli": "gemini-extension.json",
};
/** Variables a harness always passes through, independent of `env_vars`. */
const SAFE_BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];

function harnessRoot(harness) {
  return fileURLToPath(new URL(`../harnesses/${harness}/`, import.meta.url));
}

function expandPathVariables(value, root) {
  return value.replace(/\$\{(?:[A-Z_]*PLUGIN_ROOT|extensionPath)\}/g, root);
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

/**
 * The child environment a harness would actually hand the bridge.
 *
 * When `.mcp.json` declares `env_vars`, the harness forwards only those names,
 * so this reproduces that allowlist: a variable the manifest forgets is dropped
 * here and the corresponding test fails, which is how Seam 1 catches an
 * incomplete allowlist.
 */
function childEnv(config, env) {
  if (Array.isArray(config.env_vars)) return allowlistedEnv(config, env);
  if (config.env !== null && typeof config.env === "object") return sanitizedEnv(config, env);
  return { PATH: process.env.PATH, ...env };
}

/**
 * Only the safe baseline is inherited from this process; every other variable
 * must be supplied by the test, so a developer's own ORRERY_* exports and a
 * real ~/.config/orrery/config.json can never satisfy a test by accident.
 */
function withSafeBaseline(env) {
  const resolved = { ...env };
  for (const name of SAFE_BASELINE_ENV_VARS) {
    if (resolved[name] === undefined && process.env[name] !== undefined) {
      resolved[name] = process.env[name];
    }
  }
  return resolved;
}

/** Codex-style `env_vars` allowlist: unlisted variables never reach the bridge. */
function allowlistedEnv(config, env) {
  const resolved = withSafeBaseline(env);
  const allowed = new Set([...SAFE_BASELINE_ENV_VARS, ...config.env_vars]);
  const filtered = {};
  for (const name of allowed) {
    if (resolved[name] !== undefined) filtered[name] = resolved[name];
  }
  return filtered;
}

/**
 * Gemini CLI-style MCP sanitization: the child starts from the minimal OS
 * baseline only, then receives exactly the variables `mcpServers.orrery.env`
 * forwards. Gemini CLI expands an undefined `$VAR` reference to an empty
 * string, so a manifest that forgets a forward leaves the bridge unconfigured
 * here rather than silently borrowing the developer's environment.
 */
function sanitizedEnv(config, env) {
  const filtered = {};
  for (const name of SAFE_BASELINE_ENV_VARS) {
    if (process.env[name] !== undefined) filtered[name] = process.env[name];
  }
  for (const [name, reference] of Object.entries(config.env)) {
    const match = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(reference);
    assert.ok(match !== null, `${name} must forward a $VARIABLE reference, never a literal value`);
    filtered[name] = env[match[1]] ?? "";
  }
  return filtered;
}

/** Spawn the packaged MCP command exactly as the harness manifest declares it. */
async function spawnBridge(t, harness, env) {
  const root = harnessRoot(harness);
  const base = root.replace(/\/$/, "");
  const configFile = MCP_CONFIG_FILES[harness];
  assert.ok(configFile !== undefined, `no MCP config file declared for ${harness}`);
  const config = JSON.parse(await readFile(join(root, configFile), "utf8")).mcpServers.orrery;
  const args = config.args.map((arg) => expandPathVariables(arg, base));
  const childEnvVars = childEnv(config, env);
  const child = spawn(config.command, args, {
    cwd: resolve(root, expandPathVariables(config.cwd ?? ".", base)),
    env: childEnvVars,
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
  return { call, child, env: childEnvVars };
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

/** A config.json discoverable through `$XDG_CONFIG_HOME/orrery/config.json`. */
async function xdgConfigFixture(t, baseUrl) {
  const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-xdg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configDir = join(dir, "orrery");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "agent.key"), `${diskCredential}\n`, { mode: 0o600 });
  await writeFile(join(configDir, "config.json"), JSON.stringify({
    version: 1,
    url: baseUrl,
    apiKeyFile: "agent.key",
  }));
  return { xdgConfigHome: dir };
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
      // A readable env key file: the env source is still incomplete without a URL.
      const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-partial-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const envKeyFile = join(dir, "env.agent.key");
      await writeFile(envKeyFile, `${credential}\n`, { mode: 0o600 });

      for (const env of [
        { ORRERY_URL: baseUrl },
        { ORRERY_API_KEY: credential },
        { ORRERY_AGENT_KEY: credential },
        { ORRERY_API_KEY_FILE: envKeyFile },
        { ORRERY_AGENT_KEY_FILE: envKeyFile },
      ]) {
        const { call } = await spawnBridge(t, harness, { ...env, ORRERY_CONFIG_FILE: configFile });
        const response = await call("initialize");
        assert.match(response.error?.message ?? "", /never combined with/);
        assert.match(response.error?.message ?? "", /Set ORRERY_(URL|API_KEY)/);
      }
      assert.equal(requests.length, 0, "no credential may reach Orrery from a mixed source");
    });

  test(`${harness} packaged transport names an invalid ORRERY_URL instead of asking for one`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { configFile } = await configFixture(t, baseUrl);

      for (const url of [
        "ftp://orrery.example.com",
        "https://user:pass@orrery.example.com",
        "https://orrery.example.com?token=1",
        "https://orrery.example.com#fragment",
      ]) {
        const { call } = await spawnBridge(t, harness, {
          ORRERY_URL: url,
          ORRERY_API_KEY: credential,
          ORRERY_CONFIG_FILE: configFile,
        });
        const response = await call("initialize");
        assert.equal(
          response.error?.message,
          "ORRERY_URL must be an HTTP or HTTPS base URL.",
          url,
        );
      }
      assert.equal(requests.length, 0, "an invalid URL must never be contacted");
    });

  test(`${harness} packaged transport reports an empty env key file instead of borrowing config.json`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { configFile } = await configFixture(t, baseUrl);
      const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-emptykey-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const emptyKeyFile = join(dir, "empty.agent.key");
      await writeFile(emptyKeyFile, "   \n", { mode: 0o600 });

      for (const name of ["ORRERY_API_KEY_FILE", "ORRERY_AGENT_KEY_FILE"]) {
        const { call } = await spawnBridge(t, harness, {
          ORRERY_URL: baseUrl,
          [name]: emptyKeyFile,
          ORRERY_CONFIG_FILE: configFile,
        });
        const response = await call("initialize");
        assert.match(response.error?.message ?? "", /is empty/, name);
      }
      assert.equal(requests.length, 0, "an empty env key file must never borrow the config file");
    });

  test(`${harness} packaged transport discovers config.json through XDG_CONFIG_HOME`,
    { timeout: 10_000 }, async (t) => {
      const { baseUrl, requests } = await startOrrery(t, noopHandler);
      const { xdgConfigHome } = await xdgConfigFixture(t, baseUrl);

      // Only XDG_CONFIG_HOME is set: this fails if the manifest allowlist drops it.
      const { call } = await spawnBridge(t, harness, { XDG_CONFIG_HOME: xdgConfigHome });

      assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
      assert.equal(requests.at(0).headers.authorization, `Bearer ${diskCredential}`);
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

test("the Cursor manifest expands ${CURSOR_PLUGIN_ROOT} and launches the bundled transport", {
  timeout: 10_000,
}, async (t) => {
  const root = harnessRoot("cursor").replace(/\/$/, "");
  const config = JSON.parse(await readFile(join(root, MCP_CONFIG_FILES.cursor), "utf8")).mcpServers.orrery;
  assert.equal(config.type, "stdio");
  assert.deepEqual(config.args, ["${CURSOR_PLUGIN_ROOT}/scripts/mcp-stdio.mjs"]);

  const { baseUrl, requests } = await startOrrery(t, noopHandler);
  const { call, child } = await spawnBridge(t, "cursor", {
    ORRERY_URL: baseUrl,
    ORRERY_API_KEY: credential,
  });
  assert.deepEqual(child.spawnargs, ["node", join(root, "scripts", "mcp-stdio.mjs")]);
  assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
  assert.deepEqual(requests.map((request) => request.url), ["/mcp"]);
});

test("the Codex manifest allowlist is enforced, so unlisted variables never reach the bridge",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl } = await startOrrery(t, noopHandler);
    const { call, env } = await spawnBridge(t, "codex", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
      ORRERY_NOT_ON_THE_ALLOWLIST: "sneaky",
    });
    assert.equal(env.ORRERY_URL, baseUrl);
    assert.equal(env.ORRERY_API_KEY, credential);
    assert.equal(env.ORRERY_NOT_ON_THE_ALLOWLIST, undefined);
    assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
  });

test("the Gemini CLI sanitizer is enforced, so only explicitly forwarded variables reach the bridge",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl } = await startOrrery(t, noopHandler);
    const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-gemini-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const keyFile = join(dir, "agent.key");
    await writeFile(keyFile, `${credential}\n`, { mode: 0o600 });

    const forwarded = {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
      ORRERY_API_KEY_FILE: keyFile,
      ORRERY_AGENT_KEY: credential,
      ORRERY_AGENT_KEY_FILE: keyFile,
      ORRERY_CONFIG_FILE: join(dir, "config.json"),
      XDG_CONFIG_HOME: join(dir, "xdg"),
      APPDATA: join(dir, "appdata"),
    };
    const { call, env } = await spawnBridge(t, "gemini-cli", {
      ...forwarded,
      // Secret-shaped names the manifest does not forward must be redacted.
      ORRERY_UNFORWARDED_SECRET: "sneaky",
      GITHUB_TOKEN: "sneaky",
    });

    for (const [name, value] of Object.entries(forwarded)) {
      assert.equal(env[name], value, `${name} must survive Gemini CLI's sanitizer`);
    }
    assert.equal(env.ORRERY_UNFORWARDED_SECRET, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
  });

test("the Gemini CLI manifest forwards a key file past the sanitizer for the env Credential Source",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, requests } = await startOrrery(t, noopHandler);
    const dir = await mkdtemp(join(tmpdir(), "orrery-mcp-gemini-keyfile-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const keyFile = join(dir, "agent.key");
    await writeFile(keyFile, `${credential}\n`, { mode: 0o600 });

    // ORRERY_API_KEY_FILE is secret-shaped, so this only works because
    // `mcpServers.orrery.env` forwards it explicitly.
    const { call } = await spawnBridge(t, "gemini-cli", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY_FILE: keyFile,
    });
    assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
    assert.equal(requests.at(0).headers.authorization, `Bearer ${credential}`);
  });

test("the Gemini CLI manifest expands an unset $VAR to an empty string so config.json still wins",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, requests } = await startOrrery(t, noopHandler);
    const { configFile } = await configFixture(t, baseUrl);

    const { call, env } = await spawnBridge(t, "gemini-cli", { ORRERY_CONFIG_FILE: configFile });
    assert.equal(env.ORRERY_URL, "", "an undefined $ORRERY_URL must expand to an empty string");
    assert.equal(env.ORRERY_API_KEY, "");
    assert.equal(env.ORRERY_API_KEY_FILE, "");
    assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
    assert.equal(requests.at(0).headers.authorization, `Bearer ${diskCredential}`);
  });

test("the Gemini CLI manifest forwards XDG_CONFIG_HOME past the extension environment",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl, requests } = await startOrrery(t, noopHandler);
    const { xdgConfigHome } = await xdgConfigFixture(t, baseUrl);

    const { call } = await spawnBridge(t, "gemini-cli", { XDG_CONFIG_HOME: xdgConfigHome });
    assert.equal((await call("initialize")).result.protocolVersion, "2025-06-18");
    assert.equal(requests.at(0).headers.authorization, `Bearer ${diskCredential}`);
  });

test("a fresh lease is left alone, so the wait tool does not renew unnecessarily",
  { timeout: 10_000 }, async (t) => {
    const calls = [];
    let polls = 0;
    const { baseUrl } = await startOrrery(t, (rpc) => {
      const { name } = rpc.params;
      calls.push(name);
      if (name === "list_issue_questions") {
        polls += 1;
        return {
          structuredContent: {
            questions: [{
              id: "question",
              runId: "run",
              status: polls === 1 ? "open" : "answered",
              answer: polls === 1 ? null : "done",
            }],
          },
        };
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
    assert.deepEqual(calls, ["list_issue_questions", "resume_work_session", "list_issue_questions"]);
    assert.equal(result.result.structuredContent.question.answer, "done");
  });

test("tools/list augments report_progress with planSteps and stop-request guidance when missing",
  { timeout: 10_000 }, async (t) => {
    const { baseUrl } = await startOrrery(t, (rpc) => {
      if (rpc.method === "initialize") return { protocolVersion: "2025-06-18" };
      if (rpc.method === "tools/list") {
        return {
          tools: [
            { name: "report_progress", description: "Report session progress." },
            { name: "ask_for_input", description: "Ask a human." },
          ],
        };
      }
      return { content: [], structuredContent: {} };
    });
    const { call } = await spawnBridge(t, "claude-code", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
    });
    await call("initialize");
    const tools = (await call("tools/list")).result.tools;
    const reportProgress = tools.find((tool) => tool.name === "report_progress");
    assert.ok(reportProgress, "expected report_progress tool");
    assert.match(reportProgress.description, /^Report session progress\./);
    for (const token of [
      "issueId",
      "summary",
      "sessionId",
      "planSteps",
      "max 50 steps",
      "full current plan snapshot",
      "plan_steps_source = 'mcp'",
      "stopRequested",
      "stopRequestedAt",
      "stopReason",
    ]) {
      assert.ok(reportProgress.description.includes(token), `expected ${token} in report_progress description`);
    }
    const ask = tools.find((tool) => tool.name === "ask_for_input");
    assert.ok(ask.description.includes("orrery_wait_for_input"));
    assert.ok(tools.some((tool) => tool.name === "orrery_wait_for_input"));
  });

test("tools/list handles missing ask_for_input description and avoids duplication",
  { timeout: 10_000 }, async (t) => {
    const existing = "Ask a human; poll via orrery_wait_for_input.";
    let callCount = 0;
    const { baseUrl } = await startOrrery(t, (rpc) => {
      if (rpc.method === "initialize") return { protocolVersion: "2025-06-18" };
      callCount += 1;
      if (callCount === 1) return { tools: [{ name: "ask_for_input" }] };
      return { tools: [{ name: "ask_for_input", description: existing }] };
    });
    const { call } = await spawnBridge(t, "cursor", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
    });
    await call("initialize");
    const firstAsk = (await call("tools/list")).result.tools.find((tool) => tool.name === "ask_for_input");
    assert.ok(!firstAsk.description.includes("undefined"), "must not concatenate onto undefined");
    assert.ok(firstAsk.description.includes("orrery_wait_for_input"));
    const secondAsk = (await call("tools/list")).result.tools.find((tool) => tool.name === "ask_for_input");
    assert.equal(secondAsk.description, existing);
  });

test("tools/list does not duplicate planSteps guidance when report_progress already documents it",
  { timeout: 10_000 }, async (t) => {
    const existing = "Report progress with planSteps snapshot.";
    const { baseUrl } = await startOrrery(t, (rpc) => {
      if (rpc.method === "initialize") return { protocolVersion: "2025-06-18" };
      return { tools: [{ name: "report_progress", description: existing }] };
    });
    const { call } = await spawnBridge(t, "codex", {
      ORRERY_URL: baseUrl,
      ORRERY_API_KEY: credential,
    });
    await call("initialize");
    const tools = (await call("tools/list")).result.tools;
    const reportProgress = tools.find((tool) => tool.name === "report_progress");
    assert.equal(reportProgress.description, existing);
  });
