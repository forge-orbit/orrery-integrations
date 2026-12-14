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
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { packageRelease } from "./package-release.mjs";
import {
  IN_PROCESS_SHARED_MODULES,
  INSTALLER_SHARED_MODULES,
  SHARED_MODULES,
  SHARED_SKILL_RELATIVE_PATH,
  inProcessIntegrations,
  jsInProcessIntegrations,
  pythonInProcessIntegrations,
  syncShared,
} from "./sync-shared.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BRIDGE_INTEGRATIONS = [
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "devin",
  "gemini-cli",
];
const IN_PROCESS_INTEGRATIONS = {
  opencode: {
    name: "@forge-orbit/opencode-orrery",
    type: "module",
    entry: "src/index.mjs",
    types: "src/index.d.ts",
    test: "src/index.test.mjs",
    peerDependencies: { "@opencode/plugin": "*" },
  },
  pi: {
    name: "@forge-orbit/pi-orrery",
    type: "module",
    entry: "src/index.mjs",
    types: "src/index.d.ts",
    test: "src/index.test.mjs",
    peerDependencies: {
      "@earendil-works/pi-coding-agent": "*",
      typebox: "*",
    },
    pi: { extensions: ["./src/index.mjs"], skills: ["./skills"] },
  },
};
const PYTHON_IN_PROCESS_INTEGRATIONS = ["hermes"];
const ALL_IN_PROCESS_INTEGRATIONS = [
  ...Object.keys(IN_PROCESS_INTEGRATIONS),
  ...PYTHON_IN_PROCESS_INTEGRATIONS,
].toSorted();
const ALL_INTEGRATIONS = [
  ...BRIDGE_INTEGRATIONS,
  "devin-cloud",
  ...ALL_IN_PROCESS_INTEGRATIONS,
].toSorted();
const MANIFEST_FILES = {
  antigravity: "plugin.json",
  "claude-code": ".claude-plugin/plugin.json",
  codex: ".codex-plugin/plugin.json",
  cursor: ".cursor-plugin/plugin.json",
  devin: ".devin-plugin/plugin.json",
  "gemini-cli": "gemini-extension.json",
};
const HOOK_CONFIG_FILES = {
  antigravity: "hooks.json",
  "claude-code": "hooks/hooks.json",
  codex: "hooks/hooks.json",
  cursor: "hooks/hooks.json",
  devin: "hooks.json",
  "gemini-cli": "hooks/hooks.json",
};
const MCP_CONFIG_FILES = {
  antigravity: "mcp_config.json",
  "claude-code": ".mcp.json",
  codex: ".mcp.json",
  cursor: "mcp.json",
  devin: ".mcp.json",
  "gemini-cli": "gemini-extension.json",
};
const BUNDLED_LOGOS = {
  antigravity: "assets/logo.svg",
  cursor: "assets/logo.svg",
  devin: "assets/logo.svg",
  "gemini-cli": "assets/logo.svg",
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

/** Every `command` string anywhere in a Harness hook configuration. */
function collectHookCommands(value, commands = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectHookCommands(item, commands);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "command" && typeof child === "string") commands.push(child);
      else collectHookCommands(child, commands);
    }
  }
  return commands;
}

/** Expand a staged Harness path variable against its standalone bundle. */
function expandBundlePath(value, bundleDir) {
  return value.replace(/\$\{(?:[A-Z_]*PLUGIN_ROOT|extensionPath)\}/g, bundleDir);
}

/** A temp output path that does not exist yet, with cleanup registered. */
async function absentOutput(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  await rm(directory, { recursive: true, force: true });
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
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
  assert.equal(config.command, "node", `${id} must launch its staged transport with node`);
  const args = config.args.map((value) => expandBundlePath(value, bundleDir));
  const cwd = config.cwd
    ? resolve(bundleDir, expandBundlePath(config.cwd, bundleDir))
    : workDir;
  const script = resolve(cwd, args[0]);
  assert.ok(script.startsWith(`${bundleDir}${sep}`),
    `${id} must run its own staged script, got ${script}`);
  assert.ok(existsSync(script), `staged script is missing: ${script}`);
  const env = manifestChildEnv(config, { ORRERY_CONFIG_FILE: configFile });
  const child = spawn(config.command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const call = async (method, params = {}) => {
    const requestId = ++sequence;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    const line = await lines.next();
    assert.equal(line.done, false, `${id} staged MCP command should respond to ${method}`);
    const message = JSON.parse(line.value);
    assert.equal(message.id, requestId, `${id} responded to the wrong request`);
    return message;
  };
  return { call, child, env, script };
}

async function writeFixtureRepo(t, {
  drift = false,
  executable = false,
  files = {},
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "orrery-release-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "shared"), { recursive: true });
  for (const name of SHARED_MODULES) {
    await writeFile(join(root, "shared", name), `// canonical ${name}\n`);
  }
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "9.9.9", private: true }, null, 2)}\n`);
  const fixtureRoot = join(root, "harnesses", "fixture");
  const scripts = join(fixtureRoot, "scripts");
  await mkdir(scripts, { recursive: true });
  await writeFile(join(scripts, "report-hook.mjs"), "// fixture hook\n");
  for (const name of SHARED_MODULES) {
    const contents = drift && name === "credentials.mjs"
      ? "// drifted copy\n"
      : `// canonical ${name}\n`;
    await writeFile(join(scripts, name), contents);
  }
  await chmod(join(scripts, "report-hook.mjs"), executable ? 0o755 : 0o644);
  for (const [relativePath, contents] of Object.entries(files)) {
    const destination = join(fixtureRoot, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, contents);
  }
  return root;
}

/** A disposable repo with a publishable installer package and its shared core. */
async function writeInstallerFixtureRepo(t, { drift = false } = {}) {
  const root = await writeFixtureRepo(t);
  const installerRoot = join(root, "packages", "installer");
  await mkdir(join(installerRoot, "src", "shared"), { recursive: true });
  await writeFile(join(installerRoot, "package.json"), `${JSON.stringify({
    name: "@forge-orbit/orrery-integrations",
    version: "9.9.9",
  }, null, 2)}\n`);
  for (const name of INSTALLER_SHARED_MODULES) {
    const contents = drift && name === "hook-runtime.mjs"
      ? "// drifted installer copy\n"
      : `// canonical ${name}\n`;
    await writeFile(join(installerRoot, "src", "shared", name), contents);
  }
  return root;
}

/** A disposable In-Process Integration fixture with no bridge scripts. */
async function writeInProcessFixtureRepo(t, {
  drift = false,
  executable = false,
  shared = true,
  files = {},
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "orrery-release-in-process-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "shared"), { recursive: true });
  for (const name of new Set([...SHARED_MODULES, ...IN_PROCESS_SHARED_MODULES])) {
    await writeFile(join(root, "shared", name), `// canonical ${name}\n`);
  }
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "9.9.9", private: true }, null, 2)}\n`);

  const fixtureRoot = join(root, "harnesses", "pi-fixture");
  const sharedDir = join(fixtureRoot, "src", "shared");
  await mkdir(sharedDir, { recursive: true });
  await writeFile(join(fixtureRoot, "package.json"), `${JSON.stringify({
    name: "@forge-orbit/pi-fixture-orrery",
    version: "9.9.9",
    type: "module",
    peerDependencies: { "@pi/sdk": "*" },
  }, null, 2)}\n`);
  await writeFile(join(fixtureRoot, "src", "index.mjs"),
    'import { deliverReport } from "./shared/hook-runtime.mjs";\nexport { deliverReport };\n');
  await writeFile(join(fixtureRoot, "src", "index.test.mjs"),
    'import { test } from "node:test";\ntest("fixture", () => {});\n');
  if (shared) {
    for (const name of IN_PROCESS_SHARED_MODULES) {
      const contents = drift && name === "inbox-wait.mjs"
        ? "// drifted copy\n"
        : `// canonical ${name}\n`;
      await writeFile(join(sharedDir, name), contents);
    }
  }
  await chmod(join(fixtureRoot, "src", "index.mjs"), executable ? 0o755 : 0o644);
  for (const [relativePath, contents] of Object.entries(files)) {
    const destination = join(fixtureRoot, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, contents);
  }
  return root;
}

/** A disposable Python In-Process Integration fixture with tests and bytecode caches. */
async function writePythonInProcessFixtureRepo(t) {
  const root = await mkdtemp(join(tmpdir(), "orrery-release-python-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "shared"), { recursive: true });
  for (const name of SHARED_MODULES) {
    await writeFile(join(root, "shared", name), `// canonical ${name}\n`);
  }
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "9.9.9", private: true }, null, 2)}\n`);

  const fixtureRoot = join(root, "harnesses", "hermes-fixture");
  await mkdir(join(fixtureRoot, "tests"), { recursive: true });
  await mkdir(join(fixtureRoot, "__pycache__"), { recursive: true });
  await writeFile(join(fixtureRoot, "plugin.yaml"),
    "name: orrery\nversion: 9.9.9\ndescription: fixture\nlicense: MIT\n");
  await writeFile(join(fixtureRoot, "__init__.py"),
    '"""Fixture."""\nfrom .hooks import install\n\n\ndef register(ctx):\n    install(ctx)\n');
  await writeFile(join(fixtureRoot, "hooks.py"),
    '"""Fixture hooks."""\n\n\ndef install(ctx):\n    return ctx\n');
  await writeFile(join(fixtureRoot, "tests", "test_fixture.py"), "def test_ok():\n    assert True\n");
  await writeFile(join(fixtureRoot, "__pycache__", "hooks.cpython-312.pyc"), "bytecode");
  await writeFile(join(fixtureRoot, "hooks.pyc"), "bytecode");
  await writeFile(join(fixtureRoot, "README.md"), "# Fixture\n");
  return root;
}

/** A disposable repo with one Integration of each runtime model. */
async function writeMixedFixtureRepo(t) {
  const root = await mkdtemp(join(tmpdir(), "orrery-release-mixed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = new Set([...SHARED_MODULES, ...IN_PROCESS_SHARED_MODULES]);
  await mkdir(join(root, "shared"), { recursive: true });
  for (const name of modules) {
    await writeFile(join(root, "shared", name), `// canonical ${name}\n`);
  }
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "9.9.9", private: true }, null, 2)}\n`);

  const bridgeRoot = join(root, "harnesses", "bridge-fixture");
  await mkdir(join(bridgeRoot, "scripts"), { recursive: true });
  await writeFile(join(bridgeRoot, "scripts", "report-hook.mjs"), "// fixture hook\n");
  for (const name of SHARED_MODULES) {
    await writeFile(join(bridgeRoot, "scripts", name), `// canonical ${name}\n`);
  }

  const inProcessRoot = join(root, "harnesses", "in-process-fixture");
  await mkdir(join(inProcessRoot, "src", "shared"), { recursive: true });
  await writeFile(join(inProcessRoot, "package.json"), `${JSON.stringify({
    name: "@forge-orbit/in-process-fixture",
    version: "9.9.9",
    type: "module",
  }, null, 2)}\n`);
  await writeFile(join(inProcessRoot, "src", "index.mjs"), "export const ready = true;\n");
  for (const name of IN_PROCESS_SHARED_MODULES) {
    await writeFile(join(inProcessRoot, "src", "shared", name), `// canonical ${name}\n`);
  }

  const cloudRoot = join(root, "harnesses", "cloud-fixture");
  await mkdir(join(cloudRoot, ".devin-plugin"), { recursive: true });
  await writeFile(join(cloudRoot, ".devin-plugin", "plugin.json"), `${JSON.stringify({
    name: "orrery-cloud",
    version: "9.9.9",
    platforms: ["cloud"],
  }, null, 2)}\n`);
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

  await t.test("stages every Integration and writes matching checksums", async () => {
    const expectedInProcess = ALL_IN_PROCESS_INTEGRATIONS;
    assert.deepEqual(release.integrations, ALL_INTEGRATIONS);
    assert.deepEqual(release.bridges, BRIDGE_INTEGRATIONS);
    assert.deepEqual(release.inProcess, expectedInProcess);
    for (const id of expectedInProcess) {
      assert.equal(release.kinds[id], "in-process", `${id} must be classified in-process`);
    }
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
      assert.ok(!file.endsWith(".pyc"), `bytecode staged: ${file}`);
      assert.ok(!file.includes(`${sep}tests${sep}`), `Python tests staged: ${file}`);
      assert.ok(!file.includes(`${sep}__pycache__${sep}`), `bytecode cache staged: ${file}`);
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
        assert.ok(!entry.path.endsWith(".pyc"), `${id} archive contains ${entry.path}`);
        assert.ok(!entry.path.split("/").includes("tests"), `${id} archive contains ${entry.path}`);
        assert.ok(!entry.path.split("/").includes("__pycache__"), `${id} archive contains ${entry.path}`);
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

  await t.test("stages complete manifests, hooks, MCP configs, READMEs, and logos", async () => {
    for (const id of BRIDGE_INTEGRATIONS) {
      const bundleDir = join(outDir, "bundles", id);

      const manifest = JSON.parse(
        await readFile(join(bundleDir, MANIFEST_FILES[id]), "utf8"),
      );
      assert.equal(manifest.name, "orrery", `${id} manifest name`);
      assert.equal(manifest.version, repoVersion, `${id} manifest version`);
      assert.ok(
        typeof manifest.description === "string" && manifest.description.trim() !== "",
        `${id} manifest description`,
      );
      if (id !== "gemini-cli") {
        assert.equal(manifest.author?.name, "Forge Orbit", `${id} manifest author`);
      }
      if (manifest.logo) {
        assert.ok(existsSync(join(bundleDir, manifest.logo)),
          `${id} manifest logo is missing: ${manifest.logo}`);
      }
      if (BUNDLED_LOGOS[id]) {
        assert.ok(existsSync(join(bundleDir, BUNDLED_LOGOS[id])),
          `${id} bundled logo is missing: ${BUNDLED_LOGOS[id]}`);
      }

      const hooks = JSON.parse(
        await readFile(join(bundleDir, HOOK_CONFIG_FILES[id]), "utf8"),
      );
      const commands = collectHookCommands(hooks);
      assert.ok(commands.length > 0, `${id} hook config declares no commands`);
      for (const command of commands) {
        assert.ok(command.includes("report-hook.mjs"),
          `${id} hook must run its staged report-hook.mjs: ${command}`);
        assert.match(command, /--stdout=(?:none|empty-json|permission-allow|decision-allow)\b/,
          `${id} hook must declare an explicit stdout mode: ${command}`);
      }

      const mcp = JSON.parse(
        await readFile(join(bundleDir, MCP_CONFIG_FILES[id]), "utf8"),
      );
      const server = mcp.mcpServers?.orrery;
      assert.ok(server, `${id} must declare mcpServers.orrery`);
      assert.equal(server.command, "node", `${id} MCP server must launch node`);
      assert.ok(Array.isArray(server.args) && server.args.length > 0,
        `${id} MCP server must declare args`);
      const script = resolve(bundleDir, expandBundlePath(server.args[0], bundleDir));
      assert.ok(script.startsWith(`${join(bundleDir, "scripts")}${sep}`),
        `${id} MCP server must run its staged transport: ${script}`);
      assert.ok(existsSync(script), `${id} staged transport is missing: ${script}`);

      const readme = await readFile(join(bundleDir, "README.md"), "utf8");
      assert.ok(readme.trim().length > 0, `${id} staged README.md is empty`);
    }

    for (const [id, expected] of Object.entries(IN_PROCESS_INTEGRATIONS)) {
      const bundleDir = join(outDir, "bundles", id);
      const manifest = JSON.parse(await readFile(join(bundleDir, "package.json"), "utf8"));
      assert.equal(manifest.name, expected.name, `${id} package name`);
      assert.equal(manifest.version, repoVersion, `${id} package version`);
      assert.equal(manifest.type, expected.type);
      assert.deepEqual(manifest.peerDependencies, expected.peerDependencies);
      if (expected.pi !== undefined) assert.deepEqual(manifest.pi, expected.pi);
      assert.equal(Object.hasOwn(manifest, "dependencies"), false);

      for (const asset of [
        expected.entry,
        expected.types,
        ...IN_PROCESS_SHARED_MODULES.map((name) => `src/shared/${name}`),
        "README.md",
      ]) {
        assert.ok(existsSync(join(bundleDir, asset)), `${id} is missing ${asset}`);
      }
      assert.ok(!existsSync(join(bundleDir, expected.test)),
        `the ${id} unit tests must never be staged`);
      for (const name of IN_PROCESS_SHARED_MODULES) {
        assert.deepEqual(
          await readFile(join(bundleDir, "src", "shared", name)),
          await readFile(join(REPO_ROOT, "shared", name)),
          `the staged ${id} shared core drifted at ${name}`,
        );
      }
    }

    for (const id of PYTHON_IN_PROCESS_INTEGRATIONS) {
      const bundleDir = join(outDir, "bundles", id);
      for (const asset of [
        "plugin.yaml",
        "pyproject.toml",
        "__init__.py",
        "credentials.py",
        "hooks.py",
        "wait_tool.py",
        "setup_cli.py",
        "version.py",
        "README.md",
      ]) {
        assert.ok(existsSync(join(bundleDir, asset)), `${id} is missing ${asset}`);
      }
      const manifest = await readFile(join(bundleDir, "plugin.yaml"), "utf8");
      assert.match(manifest, /^name: orrery$/m);
      assert.match(manifest, new RegExp(`^version: ${repoVersion.replaceAll(".", "\\.")}$`, "m"));
      const pyproject = await readFile(join(bundleDir, "pyproject.toml"), "utf8");
      assert.match(pyproject, /^dependencies = \[\]$/m);
      assert.ok(!existsSync(join(bundleDir, "tests")), `${id} tests must never be staged`);
      assert.ok(!existsSync(join(bundleDir, "__pycache__")), `${id} caches must never be staged`);
      for (const file of await walkFiles(bundleDir)) {
        assert.ok(!file.endsWith(".pyc"), `${id} staged bytecode: ${file}`);
      }
    }
  });

  await t.test("stages and archives the orrery-workflow skill in every Integration bundle", async () => {
    for (const id of ALL_INTEGRATIONS) {
      const bundleDir = join(outDir, "bundles", id);
      assert.ok(
        existsSync(join(bundleDir, SHARED_SKILL_RELATIVE_PATH)),
        `${id} bundle is missing ${SHARED_SKILL_RELATIVE_PATH}`,
      );
      const archive = release.archives.find((entry) => entry.id === id);
      const entries = parseTar(gunzipSync(await readFile(archive.path))).map(({ path }) => path);
      assert.ok(
        entries.includes(SHARED_SKILL_RELATIVE_PATH),
        `${id} archive is missing ${SHARED_SKILL_RELATIVE_PATH}`,
      );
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
  const outDir = await absentOutput(t, "orrery-release-drift-out-");

  await assert.rejects(
    packageRelease({ root, outDir }),
    /drifted|shared runtime/i,
  );
  assert.equal(existsSync(outDir), false, "the packager must not create an output directory on drift");
});

test("the packager syncs and enforces parity on the canonical shared skill", async (t) => {
  const root = await writeFixtureRepo(t);
  const skillParts = SHARED_SKILL_RELATIVE_PATH.split("/");
  const canonicalSkillPath = join(root, "shared", ...skillParts);
  await mkdir(dirname(canonicalSkillPath), { recursive: true });
  await writeFile(canonicalSkillPath, "---\nname: orrery-workflow\ndescription: canonical\n---\nBody\n");

  const outDir = await absentOutput(t, "orrery-release-skill-drift-out-");
  await assert.rejects(
    packageRelease({ root, outDir }),
    /shared skill is missing/i,
  );
  assert.equal(existsSync(outDir), false);

  const written = await syncShared({ rootDir: root });
  assert.ok(written.includes(`harnesses/fixture/${SHARED_SKILL_RELATIVE_PATH}`));
  const okOut = await absentOutput(t, "orrery-release-skill-ok-out-");
  const release = await packageRelease({ root, outDir: okOut });
  assert.equal(release.integrations.length, 1);

  await writeFile(
    join(root, "harnesses", "fixture", ...skillParts),
    "---\nname: orrery-workflow\ndescription: drifted\n---\nStale\n",
  );
  const driftedOut = await absentOutput(t, "orrery-release-skill-drifted-out-");
  await assert.rejects(
    packageRelease({ root, outDir: driftedOut }),
    /shared skill drifted/i,
  );
  assert.equal(existsSync(driftedOut), false);
});

test("excluded files and directories never reach a fixture bundle or archive", async (t) => {
  const root = await writeFixtureRepo(t, {
    files: {
      ".DS_Store": "junk",
      "node_modules/junk.txt": "junk",
      "scripts/notes.test.mjs": "// test file\n",
    },
  });
  const outDir = await absentOutput(t, "orrery-release-exclude-out-");
  const release = await packageRelease({ root, outDir });
  const bundleDir = join(outDir, "bundles", "fixture");

  const staged = (await walkFiles(bundleDir)).map((file) =>
    relative(bundleDir, file).split(sep).join("/"));
  const archived = parseTar(gunzipSync(await readFile(release.archives[0].path)))
    .map(({ path }) => path);
  for (const forbidden of [".DS_Store", "node_modules/junk.txt", "scripts/notes.test.mjs"]) {
    assert.ok(!staged.includes(forbidden), `${forbidden} was staged`);
    assert.ok(!archived.includes(forbidden), `${forbidden} was archived`);
  }
});

test("the packager rejects a root-level JS import that escapes the bundle", async (t) => {
  const root = await writeFixtureRepo(t, {
    files: { "escape.mjs": 'import "../shared/credentials.mjs";\n' },
  });
  const outDir = await absentOutput(t, "orrery-release-js-escape-out-");

  await assert.rejects(
    packageRelease({ root, outDir }),
    /escape|outside its bundle|monorepo/i,
  );
});

test("the packager resolves JS imports against the bundle root and rejects escapes", async (t) => {
  const root = await writeFixtureRepo(t, {
    files: { "escape.mjs": 'import "../devin/plugin.json";\n' },
  });
  const outDir = await absentOutput(t, "orrery-release-js-resolve-out-");

  await assert.rejects(
    packageRelease({ root, outDir }),
    /outside its bundle/i,
  );
});

test("the packager rejects a root-level Markdown link that escapes the bundle", async (t) => {
  const root = await writeFixtureRepo(t, {
    files: { "README.md": "See [the other plugin](../devin/).\n" },
  });
  const outDir = await absentOutput(t, "orrery-release-md-escape-out-");

  await assert.rejects(
    packageRelease({ root, outDir }),
    /outside its bundle/i,
  );
});

test("the drift guard accepts a synced fixture and archives executable bits", async (t) => {
  const root = await writeFixtureRepo(t, { executable: true });
  const outDir = await absentOutput(t, "orrery-release-exec-out-");

  const release = await packageRelease({ root, outDir });
  const staged = join(outDir, "bundles", "fixture", "scripts", "report-hook.mjs");
  assert.equal((await stat(staged)).mode & 0o777, 0o755);

  const entries = parseTar(gunzipSync(await readFile(release.archives[0].path)));
  const entry = entries.find(({ path }) => path === "scripts/report-hook.mjs");
  assert.ok(entry, "the executable script must be archived");
  assert.equal(entry.mode & 0o111, 0o111, "the executable bit must survive archiving");
});

test("an In-Process Integration is discovered, synced, parity-checked, and staged without its tests", async (t) => {
  const root = await writeInProcessFixtureRepo(t, { executable: true, shared: false });
  const discovered = await inProcessIntegrations(join(root, "harnesses"));
  assert.deepEqual(discovered, ["pi-fixture"]);
  assert.deepEqual(await jsInProcessIntegrations(join(root, "harnesses")), ["pi-fixture"]);

  const written = await syncShared({ rootDir: root });
  assert.deepEqual(written, IN_PROCESS_SHARED_MODULES.map((name) => `harnesses/pi-fixture/src/shared/${name}`));
  for (const name of IN_PROCESS_SHARED_MODULES) {
    assert.deepEqual(
      await readFile(join(root, "harnesses", "pi-fixture", "src", "shared", name)),
      await readFile(join(root, "shared", name)),
      `syncShared must copy ${name} verbatim`,
    );
  }

  const outDir = await absentOutput(t, "orrery-release-in-process-out-");
  const release = await packageRelease({ root, outDir });
  assert.deepEqual(release.integrations, ["pi-fixture"]);
  assert.deepEqual(release.bridges, []);
  assert.deepEqual(release.inProcess, ["pi-fixture"]);
  assert.equal(release.kinds["pi-fixture"], "in-process");

  const bundleDir = join(outDir, "bundles", "pi-fixture");
  const staged = (await walkFiles(bundleDir)).map((file) =>
    relative(bundleDir, file).split(sep).join("/"));
  for (const expected of [
    "package.json",
    "src/index.mjs",
    ...IN_PROCESS_SHARED_MODULES.map((name) => `src/shared/${name}`),
  ]) {
    assert.ok(staged.includes(expected), `${expected} was not staged`);
  }
  assert.ok(!staged.includes("src/index.test.mjs"), "in-process tests must never be staged");
  assert.equal((await stat(join(bundleDir, "src", "index.mjs"))).mode & 0o777, 0o755);

  const archived = parseTar(gunzipSync(await readFile(release.archives[0].path)))
    .map(({ path }) => path);
  assert.ok(archived.includes("package.json"));
  assert.ok(archived.includes("src/shared/inbox-wait.mjs"));
  assert.ok(!archived.includes("src/index.test.mjs"), "in-process tests must never be archived");
});

test("a Python In-Process Integration is discovered, classified, and staged without tests or caches", async (t) => {
  const root = await writePythonInProcessFixtureRepo(t);
  const harnessesDir = join(root, "harnesses");
  assert.deepEqual(await inProcessIntegrations(harnessesDir), ["hermes-fixture"]);
  assert.deepEqual(await jsInProcessIntegrations(harnessesDir), []);
  assert.deepEqual(await pythonInProcessIntegrations(harnessesDir), ["hermes-fixture"]);

  const before = await readFile(join(harnessesDir, "hermes-fixture", "__init__.py"));
  const written = await syncShared({ rootDir: root });
  assert.deepEqual(written, [], "a Python Integration must never receive JS shared copies");
  assert.deepEqual(
    await readFile(join(harnessesDir, "hermes-fixture", "__init__.py")),
    before,
  );

  const outDir = await absentOutput(t, "orrery-release-python-out-");
  const release = await packageRelease({ root, outDir });
  assert.deepEqual(release.integrations, ["hermes-fixture"]);
  assert.deepEqual(release.bridges, []);
  assert.deepEqual(release.inProcess, ["hermes-fixture"]);
  assert.equal(release.kinds["hermes-fixture"], "in-process");

  const bundleDir = join(outDir, "bundles", "hermes-fixture");
  const staged = (await walkFiles(bundleDir)).map((file) =>
    relative(bundleDir, file).split(sep).join("/"));
  for (const expected of ["plugin.yaml", "__init__.py", "hooks.py", "README.md"]) {
    assert.ok(staged.includes(expected), `${expected} was not staged`);
  }
  for (const forbidden of ["tests/test_fixture.py", "__pycache__/hooks.cpython-312.pyc", "hooks.pyc"]) {
    assert.ok(!staged.includes(forbidden), `${forbidden} was staged`);
  }

  const archived = parseTar(gunzipSync(await readFile(release.archives[0].path)))
    .map(({ path }) => path);
  assert.ok(archived.includes("plugin.yaml"));
  assert.ok(archived.includes("__init__.py"));
  for (const forbidden of ["tests/test_fixture.py", "__pycache__/hooks.cpython-312.pyc", "hooks.pyc"]) {
    assert.ok(!archived.includes(forbidden), `${forbidden} was archived`);
  }
});

test("the packager refuses a drifted In-Process shared core before staging", async (t) => {
  const root = await writeInProcessFixtureRepo(t, { drift: true });
  const outDir = await absentOutput(t, "orrery-release-in-process-drift-out-");

  await assert.rejects(
    packageRelease({ root, outDir }),
    /drifted|shared runtime/i,
  );
  assert.equal(existsSync(outDir), false,
    "the packager must not create an output directory on in-process drift");
});

test("release kinds cover bridge, cloud, and in-process Integrations", async (t) => {
  const root = await writeMixedFixtureRepo(t);
  const outDir = await absentOutput(t, "orrery-release-mixed-out-");
  const release = await packageRelease({ root, outDir });

  assert.deepEqual(release.integrations,
    ["bridge-fixture", "cloud-fixture", "in-process-fixture"]);
  assert.deepEqual(release.kinds, {
    "bridge-fixture": "bridge",
    "cloud-fixture": "cloud",
    "in-process-fixture": "in-process",
  });
  assert.deepEqual(release.bridges, ["bridge-fixture"]);
  assert.deepEqual(release.inProcess, ["in-process-fixture"]);
});

test("the packager accepts nested intra-bundle references, including .d.ts files", async (t) => {
  const root = await writeInProcessFixtureRepo(t, {
    files: {
      "src/nested/helper.mjs": 'import "../shared/credentials.mjs";\nexport const ready = true;\n',
      "src/nested/types.d.ts": 'export * from "../shared/hook-runtime.mjs";\n',
    },
  });
  const outDir = await absentOutput(t, "orrery-release-nested-ok-out-");
  const release = await packageRelease({ root, outDir });
  const bundleDir = join(outDir, "bundles", "pi-fixture");
  assert.ok(existsSync(join(bundleDir, "src", "nested", "helper.mjs")));
  assert.ok(existsSync(join(bundleDir, "src", "nested", "types.d.ts")));
  const archived = parseTar(gunzipSync(await readFile(release.archives[0].path)))
    .map(({ path }) => path);
  assert.ok(archived.includes("src/nested/helper.mjs"));
  assert.ok(archived.includes("src/nested/types.d.ts"));
});

test("the packager rejects .d.ts and nested imports that climb above the bundle root", async (t) => {
  const root = await writeInProcessFixtureRepo(t, {
    files: {
      "src/types.d.ts": 'export * from "../../shared/hook-runtime.mjs";\n',
    },
  });
  const outDir = await absentOutput(t, "orrery-release-types-escape-out-");
  await assert.rejects(
    packageRelease({ root, outDir }),
    /outside its bundle/i,
  );

  const rootFile = await writeInProcessFixtureRepo(t, {
    files: {
      "escape.mjs": 'import "../shared/credentials.mjs";\n',
    },
  });
  const rootOut = await absentOutput(t, "orrery-release-root-escape-out-");
  await assert.rejects(
    packageRelease({ root: rootFile, outDir: rootOut }),
    /outside its bundle/i,
  );
});

test("the packager refuses a drifted installer shared core before staging", async (t) => {
  const root = await writeInstallerFixtureRepo(t, { drift: true });
  const outDir = await absentOutput(t, "orrery-release-installer-drift-out-");
  await assert.rejects(
    packageRelease({ root, outDir }),
    /installer.*drifted|shared runtime/i,
  );
  assert.equal(existsSync(outDir), false,
    "the packager must not create an output directory on installer drift");
});

test("bundles-only staging skips archives and checksums for the installer prepack", async (t) => {
  const outDir = await absentOutput(t, "orrery-release-bundles-only-");
  const release = await packageRelease({ outDir, bundlesOnly: true });

  assert.equal(release.bundlesOnly, true);
  assert.equal(release.bundleRoot, outDir);
  assert.equal(release.installer, true, "the installer shared core must be parity-checked");
  assert.deepEqual(release.integrations, ALL_INTEGRATIONS);
  assert.equal(release.archives.length, 0);
  assert.equal(release.checksumFile, null);
  assert.equal(existsSync(join(outDir, "bundles")), false, "bundles-only must not nest another bundles/ directory");
  assert.equal(existsSync(join(outDir, "archives")), false);
  assert.equal(existsSync(join(outDir, "SHA256SUMS")), false);
  for (const id of ALL_INTEGRATIONS) {
    const bundleDir = join(outDir, id);
    assert.ok(existsSync(bundleDir), `${id} bundle directory is missing`);
    assert.ok((await walkFiles(bundleDir)).length > 0, `${id} bundle is empty`);
  }
});
