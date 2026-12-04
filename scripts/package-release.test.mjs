// Seam 3 (release packaging): run the zero-dependency packager into a temp
// directory outside the repository, then prove every staged Integration is
// self-contained and runnable without the monorepo.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { packageRelease } from "./package-release.mjs";
import { SHARED_MODULES } from "./sync-shared.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BRIDGE_INTEGRATIONS = [
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "devin",
  "gemini-cli",
];
const ALL_INTEGRATIONS = [...BRIDGE_INTEGRATIONS, "devin-cloud"].toSorted();
const MCP_CONFIG_FILES = {
  antigravity: "mcp_config.json",
  "claude-code": ".mcp.json",
  codex: ".mcp.json",
  cursor: "mcp.json",
  devin: ".mcp.json",
  "gemini-cli": "gemini-extension.json",
};
const BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];
const DISK_KEY = "release-test-disk-key";

async function walkFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkFiles(absolute));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files.toSorted();
}

/** A minimal USTAR reader: enough to inspect names, sizes, and mode bits. */
function parseTar(buffer) {
  const readString = (source, offset, length) => {
    const field = source.subarray(offset, offset + length);
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? length : end).toString("utf8");
  };
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = readString(header, 345, 155);
    const name = readString(header, 0, 100);
    const size = Number.parseInt(readString(header, 124, 12).trim() || "0", 8);
    const mode = Number.parseInt(readString(header, 100, 8).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    entries.push({ path: prefix ? `${prefix}/${name}` : name, mode, size, type });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function parseChecksums(text) {
  return text.trim().split("\n").map((line) => {
    const match = /^([a-f0-9]{64})\s+(\S+)$/.exec(line.trim());
    assert.ok(match, `invalid SHA256SUMS line: ${line}`);
    return { digest: match[1], path: match[2] };
  });
}

/** Only the four safe OS variables come from this process, never its ORRERY_* exports. */
function baselineEnv(extra) {
  const env = { ...extra };
  for (const name of BASELINE_ENV_VARS) {
    if (env[name] === undefined && process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  return env;
}

/** Reproduce the exact child environment each Harness hands its MCP server. */
function manifestChildEnv(config, env) {
  if (Array.isArray(config.env_vars)) {
    const resolved = baselineEnv(env);
    const allowed = new Set([...BASELINE_ENV_VARS, ...config.env_vars]);
    const filtered = {};
    for (const name of allowed) {
      if (resolved[name] !== undefined) filtered[name] = resolved[name];
    }
    return filtered;
  }
  if (config.env !== null && typeof config.env === "object") {
    const filtered = {};
    for (const name of BASELINE_ENV_VARS) {
      if (process.env[name] !== undefined) filtered[name] = process.env[name];
    }
    for (const [name, reference] of Object.entries(config.env)) {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(reference);
      assert.ok(match !== null, `${name} must forward a $VARIABLE reference`);
      filtered[name] = env[match[1]] ?? "";
    }
    return filtered;
  }
  return baselineEnv(env);
}

async function configFixture(t, baseUrl) {
  const dir = await mkdtemp(join(tmpdir(), "orrery-release-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "keys"), { recursive: true });
  await writeFile(join(dir, "keys", "agent.key"), `${DISK_KEY}\n`, { mode: 0o600 });
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({
    version: 1,
    url: baseUrl,
    apiKeyFile: "keys/agent.key",
  }));
  return configFile;
}

async function startOrrery(t) {
  const requests = [];
  let failure;
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const rpc = JSON.parse(body);
      requests.push({ url: request.url, headers: request.headers, rpc });
      assert.equal(request.url, "/mcp");
      assert.equal(request.headers.authorization, `Bearer ${DISK_KEY}`);
      let result;
      if (rpc.method === "initialize") {
        result = { protocolVersion: "2025-06-18" };
      } else if (rpc.method === "tools/list") {
        result = { tools: [{ name: "list_projects", inputSchema: { type: "object" } }] };
      } else {
        throw new Error(`Unexpected MCP method ${rpc.method}`);
      }
      const payload = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
      if (rpc.method === "initialize") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(payload);
      } else {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(`event: message\r\ndata: ${payload}\r\n\r\n`);
      }
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests, failure: () => failure };
}

async function spawnStagedMcp(t, {
  id, bundleDir, workDir, configFile,
}) {
  const configFileOnDisk = MCP_CONFIG_FILES[id];
  assert.ok(configFileOnDisk, `no MCP config file declared for ${id}`);
  const config = JSON.parse(
    await readFile(join(bundleDir, configFileOnDisk), "utf8"),
  ).mcpServers.orrery;
  const expand = (value) =>
    value.replace(/\$\{(?:[A-Z_]*PLUGIN_ROOT|extensionPath)\}/g, bundleDir);
  const args = config.args.map(expand);
  const cwd = config.cwd
    ? resolve(bundleDir, expand(config.cwd))
    : workDir;
  const script = resolve(cwd, args[0]);
  assert.ok(script.startsWith(`${bundleDir}${sep}`),
    `${id} must run its own staged script, got ${script}`);
  assert.ok(existsSync(script), `staged script is missing: ${script}`);
  const env = manifestChildEnv(config, { ORRERY_CONFIG_FILE: configFile });
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const call = async (method, params = {}) => {
    const id = ++sequence;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const line = await lines.next();
    assert.equal(line.done, false, `${id} staged MCP command should respond`);
    const message = JSON.parse(line.value);
    assert.equal(message.id, id);
    return message;
  };
  return { call, child, env, script };
}

async function writeFixtureRepo(t, { drift = false, executable = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orrery-release-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "shared"), { recursive: true });
  for (const name of SHARED_MODULES) {
    await writeFile(join(root, "shared", name), `// canonical ${name}\n`);
  }
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "9.9.9", private: true }, null, 2)}\n`);
  const scripts = join(root, "harnesses", "fixture", "scripts");
  await mkdir(scripts, { recursive: true });
  await writeFile(join(scripts, "report-hook.mjs"), "// fixture hook\n");
  for (const name of SHARED_MODULES) {
    const contents = drift && name === "credentials.mjs"
      ? "// drifted copy\n"
      : `// canonical ${name}\n`;
    await writeFile(join(scripts, name), contents);
  }
  await chmod(join(scripts, "report-hook.mjs"), executable ? 0o755 : 0o644);
  return root;
}

test("release packaging stages, archives, and runs every Integration outside the repo", {
  timeout: 120_000,
}, async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "orrery-release-"));
  const workDir = await mkdtemp(join(tmpdir(), "orrery-release-cwd-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  assert.ok(!outDir.startsWith(`${REPO_ROOT}${sep}`), "the release must be built outside the repository");

  const release = await packageRelease({ outDir });
  const repoVersion = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")).version;

  await t.test("stages all seven Integrations and writes matching checksums", async () => {
    assert.deepEqual(release.integrations, ALL_INTEGRATIONS);
    assert.deepEqual(release.bridges, BRIDGE_INTEGRATIONS);
    assert.equal(release.version, repoVersion);

    const sums = parseChecksums(await readFile(join(outDir, "SHA256SUMS"), "utf8"));
    assert.equal(sums.length, ALL_INTEGRATIONS.length);

    for (const id of ALL_INTEGRATIONS) {
      assert.ok(existsSync(join(outDir, "bundles", id)), `${id} bundle directory is missing`);
      const archiveName = `orrery-${id}-v${repoVersion}.tar.gz`;
      const archivePath = join(outDir, "archives", archiveName);
      assert.ok(existsSync(archivePath), `${archiveName} is missing`);
      const entry = sums.find(({ path }) => path === `archives/${archiveName}`);
      assert.ok(entry, `SHA256SUMS must list ${archiveName}`);
      const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
      assert.equal(entry.digest, digest, `${archiveName} digest mismatch`);
    }
  });

  await t.test("excludes tests, scaffolding, and monorepo-escaping references", async () => {
    const staged = await walkFiles(join(outDir, "bundles"));
    assert.ok(staged.length > 0);
    for (const file of staged) {
      assert.ok(!file.endsWith(".test.mjs"), `test file staged: ${file}`);
      assert.ok(!file.endsWith(".DS_Store"), `scaffolding staged: ${file}`);
      const contents = await readFile(file);
      if (contents.includes(0)) continue;
      const text = contents.toString("utf8");
      assert.ok(!/\.\.\/shared(?:\/|\b)/.test(text), `staged file escapes to shared: ${file}`);
      assert.ok(!text.includes("../../"), `staged file escapes the bundle: ${file}`);
    }

    for (const id of ALL_INTEGRATIONS) {
      const archivePath = join(outDir, "archives", `orrery-${id}-v${repoVersion}.tar.gz`);
      const entries = parseTar(gunzipSync(await readFile(archivePath)));
      assert.ok(entries.length > 0, `${id} archive is empty`);
      for (const entry of entries) {
        assert.ok(!entry.path.endsWith(".test.mjs"), `${id} archive contains ${entry.path}`);
        assert.ok(!entry.path.endsWith(".DS_Store"), `${id} archive contains ${entry.path}`);
      }
    }
  });

  await t.test("preserves source mode bits on staged files", async () => {
    for (const id of ALL_INTEGRATIONS) {
      const bundleDir = join(outDir, "bundles", id);
      for (const file of await walkFiles(bundleDir)) {
        const relativePath = relative(bundleDir, file);
        const source = join(REPO_ROOT, "harnesses", id, relativePath);
        assert.equal(
          (await stat(file)).mode & 0o7777,
          (await stat(source)).mode & 0o7777,
          `mode mismatch for ${id}/${relativePath.split(sep).join("/")}`,
        );
      }
    }
  });

  await t.test("produces deterministic archives across two runs", async () => {
    const secondOut = await mkdtemp(join(tmpdir(), "orrery-release-second-"));
    t.after(() => rm(secondOut, { recursive: true, force: true }));
    const second = await packageRelease({ outDir: secondOut });
    const secondDigests = Object.fromEntries(
      second.archives.map(({ id, sha256 }) => [id, sha256]),
    );
    for (const { id, sha256 } of release.archives) {
      assert.equal(sha256, secondDigests[id], `${id} archive is not deterministic`);
    }
  });

  await t.test("stages a secret-free Devin Cloud bundle with no local script surface", async () => {
    const bundleDir = join(outDir, "bundles", "devin-cloud");
    const manifest = JSON.parse(
      await readFile(join(bundleDir, ".devin-plugin", "plugin.json"), "utf8"),
    );
    assert.deepEqual(manifest.platforms, ["cloud"]);

    const mcpText = await readFile(join(bundleDir, ".mcp.json"), "utf8");
    const server = JSON.parse(mcpText).mcpServers.orrery;
    assert.equal(server.url, "${ORRERY_URL}/mcp");
    assert.equal(server.headers.Authorization, "Bearer ${ORRERY_TOKEN}");
    assert.equal(server.command, undefined);
    for (const value of [server.url, ...Object.values(server.headers)]) {
      const stripped = value.replace(/\$\{[A-Z_]+\}/g, "");
      assert.ok(!/(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{12,}/.test(stripped),
        `Devin Cloud MCP value carries a literal secret: ${value}`);
    }

    for (const asset of [
      "skills/orrery-workflow/SKILL.md",
      "assets/logo.svg",
      "README.md",
    ]) {
      assert.ok(existsSync(join(bundleDir, asset)), `devin-cloud is missing ${asset}`);
    }
    assert.ok(!existsSync(join(bundleDir, "scripts")), "devin-cloud must not ship local scripts");
    assert.ok(!existsSync(join(bundleDir, "hooks.json")), "devin-cloud must not ship lifecycle hooks");
  });

  for (const id of BRIDGE_INTEGRATIONS) {
    await t.test(`${id} staged MCP transport runs outside the monorepo with config.json`, {
      timeout: 20_000,
    }, async (subtest) => {
      const bundleDir = join(outDir, "bundles", id);
      const { baseUrl, requests, failure } = await startOrrery(subtest);
      const configFile = await configFixture(subtest, baseUrl);
      const { call, env } = await spawnStagedMcp(subtest, {
        id, bundleDir, workDir, configFile,
      });

      // The child only sees the four safe OS variables plus explicit test values.
      assert.equal(env.ORRERY_CONFIG_FILE, configFile);
      for (const name of [
        "ORRERY_URL",
        "ORRERY_API_KEY",
        "ORRERY_AGENT_KEY",
        "ORRERY_API_KEY_FILE",
        "ORRERY_AGENT_KEY_FILE",
        "XDG_CONFIG_HOME",
      ]) {
        assert.ok(
          env[name] === undefined || env[name] === "",
          `${name} must never inherit an ambient value`,
        );
      }

      const initialized = await call("initialize");
      assert.equal(initialized.result.protocolVersion, "2025-06-18");
      const listed = await call("tools/list");
      assert.deepEqual(
        listed.result.tools.map(({ name }) => name),
        ["list_projects", "orrery_wait_for_input"],
      );
      assert.equal(failure(), undefined);
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.equal(request.url, "/mcp");
        assert.equal(request.headers.authorization, `Bearer ${DISK_KEY}`);
      }
    });
  }
});

test("the packager refuses a drifted bundled shared runtime before staging", async (t) => {
  const root = await writeFixtureRepo(t, { drift: true });
  const outDir = await mkdtemp(join(tmpdir(), "orrery-release-drift-out-"));
  await rm(outDir, { recursive: true, force: true });
  t.after(() => rm(outDir, { recursive: true, force: true }));

  await assert.rejects(
    packageRelease({ root, outDir }),
    /drifted|shared runtime/i,
  );
  assert.equal(existsSync(outDir), false, "the packager must not create an output directory on drift");
});

test("the drift guard accepts a synced fixture and archives executable bits", async (t) => {
  const root = await writeFixtureRepo(t, { executable: true });
  const outDir = await mkdtemp(join(tmpdir(), "orrery-release-exec-out-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await rm(outDir, { recursive: true, force: true });

  const release = await packageRelease({ root, outDir });
  const staged = join(outDir, "bundles", "fixture", "scripts", "report-hook.mjs");
  assert.equal((await stat(staged)).mode & 0o777, 0o755);

  const entries = parseTar(gunzipSync(await readFile(release.archives[0].path)));
  const entry = entries.find(({ path }) => path === "scripts/report-hook.mjs");
  assert.ok(entry, "the executable script must be archived");
  assert.equal(entry.mode & 0o111, 0o111, "the executable bit must survive archiving");
});
