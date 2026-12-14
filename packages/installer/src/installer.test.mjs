// Installer contract tests: argument parsing, secret-safe credential writes,
// all ten Harness adapters, real loopback /mcp verification, non-interactive
// CLI subprocesses, and the interactive TUI against an injected UI adapter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HARNESS_IDS, parseArgs } from "./args.mjs";
import { inspectExistingCredentials, writeConfigCredentials } from "./credentials-store.mjs";
import {
  HARNESSES,
  createHarnessContext,
  detectAllHarnesses,
  getHarness,
  resolveBundleDir,
} from "./harnesses.mjs";
import { verifyMcpConnectivity } from "./verify-mcp.mjs";
import {
  BUNDLED_SKILL_FILE,
  SKILL_HARNESS_IDS,
  SKILL_NAME,
  canonicalSkillDir,
  harnessSkillDir,
  installSkills,
  removeSkills,
} from "./skills-store.mjs";
import { runCli } from "./cli.mjs";
import { CANCEL, runInteractiveInstaller } from "./tui.mjs";
import { resolveCredentials } from "./shared/credentials.mjs";
import { packageRelease } from "../../../scripts/package-release.mjs";

const BIN = resolve(fileURLToPath(new URL("../bin/orrery-integrations.mjs", import.meta.url)));
const REPOSITORY = "forge-orbit/orrery-integrations";
const BINARY_FOR = Object.freeze({
  "claude-code": "claude",
  codex: "codex",
  cursor: "cursor",
  devin: "devin",
  "devin-cloud": "devin",
  "gemini-cli": "gemini",
  antigravity: "agy",
  pi: "pi",
  opencode: "opencode",
  hermes: "hermes",
});
const BASELINE_ENV_VARS = ["PATH", "HOME", "USERPROFILE", "SystemRoot"];

async function tempDir(t, prefix = "orrery-installer-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function collector() {
  let text = "";
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
        return true;
      },
    },
    text: () => text,
  };
}

function baselineEnv(extra = {}) {
  const env = { ...extra };
  if (env.HOME !== undefined && env.USERPROFILE === undefined) env.USERPROFILE = env.HOME;
  if (env.USERPROFILE !== undefined && env.HOME === undefined) env.HOME = env.USERPROFILE;
  for (const name of BASELINE_ENV_VARS) {
    if (env[name] === undefined && process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  return env;
}

async function makeContext({
  detected = [],
  packageRoot = "/nonexistent/installer",
  repoRoot = "/nonexistent/repo",
  source = null,
  run = async () => {},
  cursorDirectory = false,
} = {}) {
  const binaries = new Map(
    detected.map((id) => [BINARY_FOR[id], `/fake/bin/${BINARY_FOR[id]}`]),
  );
  return createHarnessContext({
    env: { HOME: "/home/tester", PATH: "/fake/bin" },
    platform: "linux",
    packageRoot,
    repoRoot,
    source,
    run,
    which: async (name) => binaries.get(name) ?? null,
    directoryExists: async (directory) => {
      if (cursorDirectory && directory === "/home/tester/.cursor") return true;
      try {
        return (await stat(directory)).isDirectory();
      } catch {
        return false;
      }
    },
  });
}

async function bundleRoots(t) {
  const root = await tempDir(t, "orrery-installer-bundles-");
  const packageRoot = join(root, "installer");
  const repoRoot = join(root, "repo");
  for (const id of HARNESS_IDS) {
    await mkdir(join(packageRoot, "bundles", id), { recursive: true });
    await mkdir(join(repoRoot, "harnesses", id), { recursive: true });
  }
  return { root, packageRoot, repoRoot };
}

function mockUi({
  chosen = ["cursor"],
  confirmations = [true],
  textValue = "https://orrery.example.com",
  passwordValue = "orrery-secret-value",
} = {}) {
  const calls = {
    selects: [],
    texts: [],
    passwords: [],
    confirms: [],
    notes: [],
    logs: [],
    outros: [],
    cancels: [],
  };
  const confirmQueue = [...confirmations];
  return {
    calls,
    intro() {},
    outro(message) {
      calls.outros.push(message);
    },
    note(message, title) {
      calls.notes.push({ message, title });
    },
    log: {
      info(message) {
        calls.logs.push(message);
      },
      warn(message) {
        calls.logs.push(message);
      },
      error(message) {
        calls.logs.push(message);
      },
      success(message) {
        calls.logs.push(message);
      },
    },
    async selectHarnesses(input) {
      calls.selects.push(input);
      return chosen;
    },
    async text(input) {
      calls.texts.push(input);
      return textValue;
    },
    async password(input) {
      calls.passwords.push(input);
      return passwordValue;
    },
    async confirm(input) {
      calls.confirms.push(input);
      return confirmQueue.shift() ?? true;
    },
    spinner() {
      return { start() {}, stop() {}, message() {} };
    },
    isCancel(value) {
      return value === CANCEL;
    },
    cancel(message) {
      calls.cancels.push(message);
    },
    close() {},
  };
}

/** In-memory filesystem for Windows path simulation and dry-run proof. */
function memoryFileSystem() {
  const files = new Map();
  const modes = new Map();
  const missing = (path) => {
    const error = new Error(`ENOENT: ${path}`);
    error.code = "ENOENT";
    return error;
  };
  return {
    files,
    modes,
    async readFile(path) {
      if (!files.has(path)) throw missing(path);
      return files.get(path);
    },
    async writeFile(path, contents, options = {}) {
      files.set(path, String(contents));
      if (options.mode !== undefined) modes.set(path, options.mode);
    },
    async mkdir(path, options = {}) {
      if (options.mode !== undefined) modes.set(path, options.mode);
    },
    async rename(from, to) {
      if (!files.has(from)) throw missing(from);
      files.set(to, files.get(from));
      files.delete(from);
      if (modes.has(from)) {
        modes.set(to, modes.get(from));
        modes.delete(from);
      }
    },
    async chmod(path, mode) {
      modes.set(path, mode);
    },
    async rm(path) {
      files.delete(path);
      modes.delete(path);
    },
  };
}

async function startMcpServer(t, {
  path = "/mcp",
  mode = "ok",
  key = "orr_ak_loopback_secret",
  tools = ["list_projects", "orrery_wait_for_input"],
} = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (mode === "redirect") {
      response.writeHead(302, { Location: "https://elsewhere.invalid/mcp" });
      response.end();
      return;
    }
    if (mode === "unauthorized") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end('{"error":"unauthorized"}');
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    requests.push({ url: request.url, authorization: request.headers.authorization, rpc });
    if (request.url !== path) {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${key}`) {
      response.writeHead(401).end();
      return;
    }
    let result;
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-06-18" };
    } else if (rpc.method === "tools/list") {
      result = { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) };
    } else {
      response.writeHead(400).end();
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
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function runInstallerSubprocess(t, args, { input, env } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: baselineEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(input ?? "");
  t.after(() => child.kill());
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

test("argument parsing covers every flag and rejects unsafe input", () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.options.verify, true);
  assert.deepEqual(parsed.options.harnesses, []);

  const repeated = parseArgs(["--harness", "claude-code,codex", "--harness", "pi"]);
  assert.equal(repeated.ok, true);
  assert.deepEqual(repeated.options.harnesses, ["claude-code", "codex", "pi"]);

  const all = parseArgs([
    "--all-detected",
    "--url", "https://orrery.example.com/base",
    "--key-env", "ORRERY_API_KEY",
    "--config-file", "/tmp/orrery/config.json",
    "--source", "remote",
    "--dry-run",
    "--list",
    "--json",
    "--no-verify",
    "--yes",
  ]);
  assert.equal(all.ok, true);
  assert.equal(all.options.allDetected, true);
  assert.equal(all.options.url, "https://orrery.example.com/base");
  assert.equal(all.options.keyEnv, "ORRERY_API_KEY");
  assert.equal(all.options.configFile, "/tmp/orrery/config.json");
  assert.equal(all.options.source, "remote");
  assert.equal(all.options.dryRun, true);
  assert.equal(all.options.list, true);
  assert.equal(all.options.json, true);
  assert.equal(all.options.verify, false);
  assert.equal(all.options.yes, true);

  const keyFile = parseArgs(["--key-file", "/tmp/agent.key"]);
  assert.equal(keyFile.ok, true);
  assert.equal(keyFile.options.keyFile, "/tmp/agent.key");
  const keyStdin = parseArgs(["--key-stdin"]);
  assert.equal(keyStdin.ok, true);
  assert.equal(keyStdin.options.keyStdin, true);

  for (const argv of [
    ["--harness", "nope"],
    ["--source", "ftp"],
    ["--key", "orr_ak_leaked"],
    ["--key-file", "a", "--key-env", "B"],
    ["--harness", "pi", "--all-detected"],
    ["--unknown"],
    ["--url"],
    ["positional"],
    ["--key-env", "1BAD"],
    ["--source"],
  ]) {
    assert.equal(parseArgs(argv).ok, false, `${argv.join(" ")} must be rejected`);
  }
  assert.equal(parseArgs(["--help"]).options.help, true);
  assert.equal(parseArgs(["--version"]).options.version, true);
});

test("credentials-store writes a 0600 ADR 0001 source and never returns the key", async (t) => {
  await t.test("POSIX default path writes config.json and agent.key", async (subtest) => {
    const home = await tempDir(subtest);
    const env = { HOME: home };
    const secret = "orr_ak_posix_secret_value";
    const result = await writeConfigCredentials({
      url: "https://orrery.example.com/reverse-proxy",
      key: secret,
      env,
      platform: "linux",
    });

    const configPath = join(home, ".config", "orrery", "config.json");
    const keyFile = join(home, ".config", "orrery", "agent.key");
    assert.equal(result.configPath, configPath);
    assert.equal(result.keyFile, keyFile);
    assert.equal(result.url, "https://orrery.example.com/reverse-proxy");
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(home, ".config", "orrery"))).mode & 0o777, 0o700);

    const config = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(config, {
      version: 1,
      url: "https://orrery.example.com/reverse-proxy",
      apiKeyFile: "agent.key",
    });
    assert.ok(!JSON.stringify(result).includes(secret), "the write result must never carry the key");
    assert.ok(!JSON.stringify(config).includes(secret), "config.json must never carry the key");

    const resolved = await resolveCredentials({ env, platform: "linux" });
    assert.equal(resolved.source, "config");
    assert.equal(resolved.url.href, "https://orrery.example.com/reverse-proxy");
    assert.equal(resolved.key, secret);

    const inspected = await inspectExistingCredentials({ env, platform: "linux" });
    assert.equal(inspected.envActive, false);
    assert.equal(inspected.config.valid, true);
    assert.equal(inspected.config.keyReadable, true);
    assert.equal(inspected.config.url, "https://orrery.example.com/reverse-proxy");
    assert.ok(!JSON.stringify(inspected).includes(secret));
  });

  await t.test("rejects every invalid URL shape before writing", async (subtest) => {
    const home = await tempDir(subtest);
    for (const url of [
      "not-a-url",
      "ftp://orrery.example.com",
      "https://user:pass@orrery.example.com",
      "https://orrery.example.com/?token=1",
      "https://orrery.example.com/#fragment",
    ]) {
      await assert.rejects(
        writeConfigCredentials({ url, key: "orrery-secret", env: { HOME: home }, platform: "linux" }),
        /HTTP\(S\)|HTTP\/S|base URL/i,
      );
    }
    assert.equal(existsSync(join(home, ".config")), false);
  });

  await t.test("reuses an existing key file without copying its contents", async (subtest) => {
    const home = await tempDir(subtest);
    const keyFile = join(home, "external.key");
    const secret = "orrery-existing-key";
    await writeFile(keyFile, `${secret}\n`, { mode: 0o600 });
    const result = await writeConfigCredentials({
      url: "https://orrery.example.com",
      keyFile,
      env: { HOME: home },
      platform: "linux",
    });
    const config = JSON.parse(await readFile(result.configPath, "utf8"));
    assert.equal(config.apiKeyFile, keyFile, "an outside key file stays an absolute reference");
    assert.equal(result.wroteKey, false);
    assert.ok(!JSON.stringify(result).includes(secret));

    const missing = join(home, "missing.key");
    await assert.rejects(
      writeConfigCredentials({
        url: "https://orrery.example.com",
        keyFile: missing,
        env: { HOME: home },
        platform: "linux",
      }),
      /Could not read/i,
    );
    const empty = join(home, "empty.key");
    await writeFile(empty, "\n");
    await assert.rejects(
      writeConfigCredentials({
        url: "https://orrery.example.com",
        keyFile: empty,
        env: { HOME: home },
        platform: "linux",
      }),
      /empty/i,
    );
  });

  await t.test("--dry-run writes nothing and still plans both files", async (subtest) => {
    const home = await tempDir(subtest);
    const secret = "orr_ak_dry_run_secret";
    const result = await writeConfigCredentials({
      url: "https://orrery.example.com",
      key: secret,
      env: { HOME: home },
      platform: "linux",
      dryRun: true,
    });
    assert.equal(existsSync(join(home, ".config")), false);
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.writes.map((write) => write.secret), [true, false]);
    assert.ok(!JSON.stringify(result).includes(secret));
  });

  await t.test("Windows resolves %APPDATA%\\orrery and writes 0600", async () => {
    const fs = memoryFileSystem();
    const env = {
      USERPROFILE: "C:\\Users\\Alice",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    };
    const secret = "orr_ak_windows_secret";
    const result = await writeConfigCredentials({
      url: "https://orrery.example.com",
      key: secret,
      env,
      platform: "win32",
      fs,
    });
    assert.equal(result.configPath, "C:\\Users\\Alice\\AppData\\Roaming\\orrery\\config.json");
    assert.equal(result.keyFile, "C:\\Users\\Alice\\AppData\\Roaming\\orrery\\agent.key");
    assert.equal(fs.modes.get(result.configPath), 0o600);
    assert.equal(fs.modes.get(result.keyFile), 0o600);
    assert.equal(fs.modes.get("C:\\Users\\Alice\\AppData\\Roaming\\orrery"), 0o700);
    const config = JSON.parse(fs.files.get(result.configPath));
    assert.deepEqual(config, {
      version: 1,
      url: "https://orrery.example.com/",
      apiKeyFile: "agent.key",
    });
    assert.ok(!fs.files.get(result.configPath).includes(secret));

    const inspected = await inspectExistingCredentials({ env, platform: "win32", fs });
    assert.equal(inspected.config.exists, true);
    assert.equal(inspected.config.valid, true);
    assert.equal(inspected.config.keyReadable, true);
    assert.ok(!JSON.stringify(inspected).includes(secret));
  });

  await t.test("inspection warns when ambient ORRERY_* variables override disk", async (subtest) => {
    const home = await tempDir(subtest);
    await writeConfigCredentials({
      url: "https://orrery.example.com",
      key: "orrery-disk-secret",
      env: { HOME: home },
      platform: "linux",
    });
    const inspected = await inspectExistingCredentials({
      env: {
        HOME: home,
        ORRERY_URL: "https://staging.example.com",
        ORRERY_API_KEY: "orr_ak_ambient_secret",
      },
      platform: "linux",
    });
    assert.equal(inspected.envActive, true);
    assert.deepEqual(inspected.activeVariables, ["ORRERY_URL", "ORRERY_API_KEY"]);
    assert.match(inspected.warning, /take precedence/i);
    assert.match(inspected.warning, /Unset them/i);
    assert.ok(!JSON.stringify(inspected).includes("orr_ak_ambient_secret"));
  });
});

test("all ten Harness adapters detect, plan, install, and explain next steps", async (t) => {
  const { packageRoot, repoRoot } = await bundleRoots(t);
  const expectedBundled = {
    "claude-code": [
      ["claude", "plugin", "marketplace", "add", REPOSITORY],
      ["claude", "plugin", "install", "orrery@forge-orbit"],
    ],
    codex: [
      ["codex", "plugin", "marketplace", "add", REPOSITORY],
      ["codex", "plugin", "add", "orrery@forge-orbit"],
    ],
    devin: [
      ["devin", "plugins", "install", "--local", join(packageRoot, "bundles", "devin")],
    ],
    "devin-cloud": [
      ["devin", "plugins", "install", `${REPOSITORY}#harnesses/devin-cloud`],
    ],
    "gemini-cli": [
      [
        "gemini", "extensions", "install", join(packageRoot, "bundles", "gemini-cli"),
        "--consent", "--skip-settings",
      ],
    ],
    antigravity: [
      ["agy", "plugin", "install", join(packageRoot, "bundles", "antigravity")],
    ],
    pi: [
      ["pi", "install", join(packageRoot, "bundles", "pi")],
    ],
    hermes: [
      [
        "hermes", "plugins", "install", `${REPOSITORY}/harnesses/hermes`,
        "--enable", "--yes-deps",
      ],
    ],
  };

  for (const [id, expected] of Object.entries(expectedBundled)) {
    await t.test(`${id} invokes its exact native argv`, async () => {
      const runs = [];
      const context = await makeContext({
        detected: [id],
        packageRoot,
        repoRoot,
        run: async (planned) => {
          runs.push([planned.command, ...planned.args]);
        },
      });
      const harness = getHarness(id);
      const plan = await harness.planInstall(context);
      assert.equal(plan.mode, "commands");
      assert.deepEqual(plan.commands.map((planned) => [planned.command, ...planned.args]), expected);
      const result = await harness.install(context);
      assert.equal(result.ok, true);
      assert.deepEqual(runs, expected);
    });
  }

  await t.test("Cursor uses a manual Marketplace plan and never runs an internal edit", async () => {
    const runs = [];
    const context = await makeContext({
      detected: ["cursor"],
      run: async (planned) => runs.push(planned),
    });
    const harness = getHarness("cursor");
    const plan = await harness.planInstall(context);
    assert.equal(plan.mode, "manual");
    assert.deepEqual(plan.commands, []);
    assert.ok(plan.steps.some((step) => step.includes("Customize")));
    assert.ok(plan.steps.some((step) => step.includes("orrery@forge-orbit")));
    const result = await harness.install(context);
    assert.equal(result.ok, true);
    assert.equal(result.manual, true);
    assert.deepEqual(runs, [], "a manual install must never execute a file edit");
  });

  await t.test("OpenCode bundled mode reports the opencode.json plugins entry", async () => {
    const runs = [];
    const context = await makeContext({
      detected: ["opencode"],
      packageRoot,
      repoRoot,
      run: async (planned) => runs.push(planned),
    });
    const harness = getHarness("opencode");
    const plan = await harness.planInstall(context);
    const bundleDir = join(packageRoot, "bundles", "opencode");
    assert.equal(plan.mode, "manual");
    assert.deepEqual(plan.commands, []);
    assert.match(plan.steps.join("\n"), /opencode\.json/);
    assert.ok(plan.steps.join("\n").includes(bundleDir),
      "the plan must name the exact local bundle path");
    const result = await harness.install(context);
    assert.equal(result.ok, true);
    assert.equal(result.manual, true);
    assert.deepEqual(runs, [], "a local OpenCode install must not run an unsupported CLI command");
  });

  await t.test("remote source selects native package commands", async () => {
    const context = await makeContext({
      detected: ["pi", "opencode", "hermes", "devin"],
      source: "remote",
    });
    const expected = {
      pi: ["pi", "install", "npm:@forge-orbit/pi-orrery"],
      opencode: ["opencode", "plugin", "add", "@forge-orbit/opencode-orrery"],
      hermes: [
        "hermes", "plugins", "install", `${REPOSITORY}/harnesses/hermes`,
        "--enable", "--yes-deps",
      ],
      devin: ["devin", "plugins", "install", `${REPOSITORY}#harnesses/devin`],
    };
    for (const [id, argv] of Object.entries(expected)) {
      const plan = await getHarness(id).planInstall(context);
      assert.deepEqual(plan.commands.map((planned) => [planned.command, ...planned.args]), [argv]);
    }
  });

  await t.test("a failed command stops that Harness and reports cleanly", async () => {
    const runs = [];
    const context = await makeContext({
      detected: ["claude-code"],
      run: async (planned) => {
        runs.push(planned);
        if (planned.args.includes("marketplace")) throw new Error("simulated marketplace failure");
      },
    });
    const result = await getHarness("claude-code").install(context);
    assert.equal(result.ok, false);
    assert.match(result.message, /simulated marketplace failure/);
    assert.equal(runs.length, 1, "the second command must not run after the first failure");
  });

  await t.test("detection pre-selects binaries and the Cursor directory", async () => {
    const context = await makeContext({
      detected: ["claude-code", "codex", "devin", "gemini-cli", "antigravity", "pi", "opencode", "hermes"],
    });
    const detections = await detectAllHarnesses(context);
    assert.deepEqual(detections.map((entry) => entry.id), HARNESS_IDS);
    for (const id of [
      "claude-code", "codex", "devin", "gemini-cli", "antigravity", "pi", "opencode", "hermes",
    ]) {
      assert.equal(detections.find((entry) => entry.id === id).detected, true, id);
    }
    assert.equal(detections.find((entry) => entry.id === "cursor").detected, false);
    assert.equal(detections.find((entry) => entry.id === "devin-cloud").detected, true,
      "Devin Cloud detects through the Devin CLI");

    const cursorContext = await makeContext({ cursorDirectory: true });
    const cursor = await getHarness("cursor").detect(cursorContext);
    assert.equal(cursor.detected, true);
    assert.match(cursor.detail, /\.cursor/);
  });

  await t.test("bundle resolution prefers staged bundles, then the monorepo", async () => {
    const { packageRoot: staged, repoRoot: repo } = await bundleRoots(t);
    assert.equal(await resolveBundleDir("pi", { packageRoot: staged, repoRoot: repo }),
      join(staged, "bundles", "pi"));
    await rm(join(staged, "bundles", "pi"), { recursive: true, force: true });
    assert.equal(await resolveBundleDir("pi", { packageRoot: staged, repoRoot: repo }),
      join(repo, "harnesses", "pi"));
  });

  await t.test("post-install notes name each Harness's real follow-up", async () => {
    const context = await makeContext({ source: "remote" });
    const expectations = {
      "claude-code": /trust/i,
      codex: /\/hooks/,
      cursor: /Marketplace/,
      devin: /mcp__orrery__\*/,
      "devin-cloud": /ORRERY_TOKEN/,
      "gemini-cli": /extensions config orrery/,
      antigravity: /agy plugin list/,
      pi: /Project Trust/,
      opencode: /Restart OpenCode/,
      hermes: /hermes orrery setup/,
    };
    for (const [id, pattern] of Object.entries(expectations)) {
      const notes = await getHarness(id).postInstallNotes(context);
      assert.ok(notes.length > 0, `${id} must explain its follow-up`);
      assert.match(notes.join("\n"), pattern, `${id} follow-up`);
    }
    assert.match((await getHarness("hermes").postInstallNotes(context)).join("\n"), /~\/\.hermes\/\.env/);
  });
});

test("bundles-only staging resolves all ten Integrations outside the monorepo", {
  timeout: 120_000,
}, async (t) => {
  const packageRoot = await tempDir(t, "orrery-installer-staged-");
  const outDir = join(packageRoot, "bundles");
  const release = await packageRelease({ outDir, bundlesOnly: true });

  assert.equal(release.bundlesOnly, true);
  assert.equal(release.bundleRoot, outDir);
  assert.equal(existsSync(join(outDir, "bundles")), false,
    "bundles-only must stage directly into <out>/<id>, never <out>/bundles/<id>");
  for (const id of HARNESS_IDS) {
    assert.ok(existsSync(join(outDir, id)), `${id} was not staged directly under ${outDir}`);
    const resolved = await resolveBundleDir(id, {
      packageRoot,
      repoRoot: "/nonexistent/repo",
      platform: "linux",
    });
    assert.equal(resolved, join(outDir, id), `${id} must resolve from the staged package root`);
  }
  assert.ok(existsSync(join(outDir, "gemini-cli", "gemini-extension.json")));
  assert.ok(existsSync(join(outDir, "antigravity", "plugin.json")));
  assert.ok(existsSync(join(outDir, "pi", "package.json")));
});

test("verify-mcp checks JSON, SSE, subpaths, redirects, 401, and unreachable servers", async (t) => {
  const key = "orr_ak_verify_loopback_key";

  await t.test("accepts JSON initialize and SSE tools/list behind a reverse-proxy subpath", async (subtest) => {
    const server = await startMcpServer(subtest, { path: "/orrery/mcp", key });
    const result = await verifyMcpConnectivity({
      credentials: { url: `${server.url}/orrery`, key },
    });
    assert.deepEqual(result, {
      ok: true,
      protocolVersion: "2025-06-18",
      toolCount: 2,
      tools: ["list_projects", "orrery_wait_for_input"],
    });
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].url, "/orrery/mcp");
    assert.equal(server.requests[1].url, "/orrery/mcp");
    assert.equal(server.requests[0].rpc.method, "initialize");
    assert.equal(server.requests[0].rpc.params.protocolVersion, "2025-06-18");
    assert.equal(server.requests[0].rpc.params.clientInfo.name, "orrery-installer");
    assert.equal(server.requests[1].rpc.method, "tools/list");
  });

  await t.test("reports a 401 with an actionable message and redacts the key", async (subtest) => {
    const server = await startMcpServer(subtest, { mode: "unauthorized", key });
    const result = await verifyMcpConnectivity({ credentials: { url: server.url, key } });
    assert.equal(result.ok, false);
    assert.match(result.message, /401/);
    assert.match(result.message, /API key/i);
    assert.ok(!result.message.includes(key));
  });

  await t.test("refuses a redirect instead of replaying the key", async (subtest) => {
    const server = await startMcpServer(subtest, { mode: "redirect", key });
    const result = await verifyMcpConnectivity({ credentials: { url: server.url, key } });
    assert.equal(result.ok, false);
    assert.match(result.message, /redirect/i);
    assert.ok(!result.message.includes(key));
  });

  await t.test("reports an unreachable server without leaking the key", async () => {
    const result = await verifyMcpConnectivity({
      credentials: { url: "http://127.0.0.1:1", key },
      timeoutMs: 2000,
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /Could not reach|fetch failed/i);
    assert.ok(!result.message.includes(key));
  });
});

test("the non-interactive CLI continues after one Harness fails and never prints the key", async (t) => {
  const home = await tempDir(t);
  const secret = "orr_ak_cli_continuation_secret";
  const configFile = join(home, "config.json");
  const runs = [];
  const stdout = collector();
  const stderr = collector();
  const code = await runCli([
    "--harness", "claude-code,codex",
    "--url", "https://orrery.example.com",
    "--key-stdin",
    "--config-file", configFile,
    "--no-verify",
    "--yes",
  ], {
    env: { HOME: home, PATH: "/fake/bin" },
    platform: "linux",
    stdin: Readable.from([`${secret}\n`]),
    stdout: stdout.stream,
    stderr: stderr.stream,
    which: async () => null,
    directoryExists: async () => false,
    runCommand: async (planned) => {
      runs.push([planned.command, ...planned.args]);
      if (planned.args.includes("install") && planned.command === "claude") {
        throw new Error("simulated Claude install failure");
      }
    },
  });

  assert.equal(code, 1);
  assert.deepEqual(runs, [
    ["claude", "plugin", "marketplace", "add", REPOSITORY],
    ["claude", "plugin", "install", "orrery@forge-orbit"],
    ["codex", "plugin", "marketplace", "add", REPOSITORY],
    ["codex", "plugin", "add", "orrery@forge-orbit"],
  ]);
  assert.match(stdout.text(), /\[ok\] codex/);
  assert.match(stderr.text(), /simulated Claude install failure/);
  assert.ok(!stdout.text().includes(secret));
  assert.ok(!stderr.text().includes(secret));
  assert.equal((await stat(join(home, "agent.key"))).mode & 0o777, 0o600);
  assert.equal((await stat(configFile)).mode & 0o777, 0o600);
});

test("non-interactive credentials honor ADR 0001 environment precedence", async (t) => {
  const home = await tempDir(t, "orrery-installer-env-precedence-");
  await writeConfigCredentials({
    url: "https://disk.example.com",
    key: "orrery-disk-secret",
    env: { HOME: home },
    platform: "linux",
  });
  const configPath = join(home, ".config", "orrery", "config.json");
  const before = await readFile(configPath, "utf8");

  await t.test("a complete ambient environment shadows an existing config.json", async () => {
    const envSecret = "orr_ak_environment_secret";
    const stdout = collector();
    const stderr = collector();
    const code = await runCli([
      "--harness", "cursor",
      "--json",
      "--no-verify",
      "--yes",
    ], {
      env: {
        HOME: home,
        ORRERY_URL: "https://env.example.com",
        ORRERY_API_KEY: envSecret,
      },
      platform: "linux",
      stdin: Readable.from([]),
      stdout: stdout.stream,
      stderr: stderr.stream,
      which: async () => null,
      directoryExists: async () => false,
    });
    assert.equal(code, 0, stderr.text());
    const summary = JSON.parse(stdout.text());
    assert.equal(summary.credentials.source, "env");
    assert.equal(summary.credentials.url, "https://env.example.com/");
    assert.ok(!stdout.text().includes(envSecret));
    assert.ok(!stderr.text().includes(envSecret));
    assert.equal(await readFile(configPath, "utf8"), before,
      "verification must not rewrite the shadowed config.json");
  });

  await t.test("a partial ambient environment fails without borrowing from config.json", async () => {
    const stdout = collector();
    const stderr = collector();
    const code = await runCli([
      "--harness", "cursor",
      "--json",
      "--no-verify",
      "--yes",
    ], {
      env: {
        HOME: home,
        ORRERY_URL: "https://partial.example.com",
      },
      platform: "linux",
      stdin: Readable.from([]),
      stdout: stdout.stream,
      stderr: stderr.stream,
      which: async () => null,
      directoryExists: async () => false,
    });
    assert.equal(code, 2);
    assert.match(stderr.text(), /ORRERY_API_KEY/);
    assert.match(stderr.text(), /environment Credential Source/);
    assert.equal(await readFile(configPath, "utf8"), before);
  });
});

test("the installer binary runs end to end against a real loopback Orrery /mcp", {
  timeout: 60_000,
}, async (t) => {
  const key = "orr_ak_e2e_key_that_must_never_print";
  const server = await startMcpServer(t, { key });
  const home = await tempDir(t, "orrery-installer-e2e-");
  const configFile = join(home, "config.json");

  await t.test("--key-env writes 0600 files and verifies /mcp", async () => {
    const result = await runInstallerSubprocess(t, [
      "--harness", "cursor",
      "--url", server.url,
      "--key-env", "ORRERY_E2E_KEY",
      "--config-file", configFile,
      "--verify",
      "--yes",
    ], {
      env: { HOME: home, ORRERY_E2E_KEY: key },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await stat(configFile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(home, "agent.key"))).mode & 0o777, 0o600);
    const resolved = await resolveCredentials({
      env: { ORRERY_CONFIG_FILE: configFile },
      platform: "linux",
    });
    assert.equal(resolved.url.href, `${server.url}/`);
    assert.equal(resolved.key, key);
    assert.match(result.stdout, /connected to \/mcp/i);
    assert.ok(!result.stdout.includes(key));
    assert.ok(!result.stderr.includes(key));
  });

  await t.test("--key-stdin writes a second independent config", async () => {
    const secondConfig = join(home, "stdin", "config.json");
    const result = await runInstallerSubprocess(t, [
      "--harness", "cursor",
      "--url", server.url,
      "--key-stdin",
      "--config-file", secondConfig,
      "--verify",
      "--yes",
    ], { env: { HOME: home }, input: `${key}\n` });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await stat(secondConfig)).mode & 0o777, 0o600);
    assert.equal((await stat(join(home, "stdin", "agent.key"))).mode & 0o777, 0o600);
    assert.ok(!result.stdout.includes(key));
    assert.ok(!result.stderr.includes(key));
  });

  await t.test("--dry-run plans commands and writes nothing", async () => {
    const dryHome = join(home, "dry-home");
    await mkdir(dryHome, { recursive: true });
    const result = await runInstallerSubprocess(t, [
      "--harness", "pi",
      "--url", server.url,
      "--key-stdin",
      "--config-file", join(dryHome, "config.json"),
      "--dry-run",
    ], { env: { HOME: dryHome }, input: `${key}\n` });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(join(dryHome, "config.json")), false);
    assert.equal(existsSync(join(dryHome, "agent.key")), false);
    assert.match(result.stdout, /would run: pi install/);
    assert.match(result.stdout, /secret contents redacted/);
    assert.ok(!result.stdout.includes(key));
    assert.ok(!result.stderr.includes(key));
  });

  await t.test("--list --json is secret-free and names all ten Harnesses", async () => {
    const result = await runInstallerSubprocess(t, ["--list", "--json"], {
      env: { HOME: home, ORRERY_URL: "https://staging.example.com", ORRERY_API_KEY: key },
    });
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.harnesses.length, 10);
    assert.deepEqual(payload.harnesses.map((entry) => entry.id), HARNESS_IDS);
    assert.equal(payload.credentials.envActive, true);
    assert.ok(!result.stdout.includes(key));
    assert.ok(!result.stderr.includes(key));
  });
});

test("--json is rejected when an interactive run would prompt", async (t) => {
  const home = await tempDir(t, "orrery-installer-json-interactive-");
  const ui = mockUi();
  const stdout = collector();
  const stderr = collector();
  const code = await runCli(["--json"], {
    env: { HOME: home },
    platform: "linux",
    stdout: stdout.stream,
    stderr: stderr.stream,
    ui,
    which: async () => null,
    directoryExists: async () => false,
  });
  assert.equal(code, 2);
  assert.match(stderr.text(), /--json requires/);
  assert.equal(ui.calls.selects.length, 0, "the TUI must not start after a JSON rejection");
  assert.equal(stdout.text(), "");
});

test("the interactive TUI pre-selects detections, reuses config, and cancels cleanly", async (t) => {
  const home = await tempDir(t, "orrery-installer-tui-");
  const secret = "orrery-tui-reuse-secret";
  await writeConfigCredentials({
    url: "https://orrery.example.com",
    key: secret,
    env: { HOME: home },
    platform: "linux",
  });

  await t.test("reuses an existing config without prompting for a URL or key", async () => {
    const ui = mockUi({ chosen: ["cursor"], confirmations: [true] });
    const context = await makeContext({ detected: ["claude-code"] });
    const summary = await runInteractiveInstaller({
      context,
      options: { yes: true, verify: false },
      ui,
      env: { HOME: home },
      platform: "linux",
      verify: false,
    });
    assert.equal(summary.ok, true);
    assert.equal(summary.cancelled, false);
    assert.equal(ui.calls.selects.length, 1);
    assert.deepEqual(ui.calls.selects[0].initialValues, ["claude-code"]);
    assert.equal(ui.calls.selects[0].options.length, 10);
    assert.equal(ui.calls.texts.length, 0, "reuse must not prompt for the URL");
    assert.equal(ui.calls.passwords.length, 0, "reuse must not prompt for the key");
    assert.equal(ui.calls.confirms.length, 1);
    assert.equal(summary.credentials.source, "config");
    assert.deepEqual(summary.results.map((result) => result.id), ["cursor"]);
    assert.equal(summary.results[0].manual, true);
    assert.ok(!ui.calls.outros.join("\n").includes(secret));
    assert.ok(!JSON.stringify(summary).includes(secret));
  });

  await t.test("cancelling the multi-select installs nothing", async () => {
    const ui = mockUi({ chosen: CANCEL });
    const context = await makeContext({ detected: [] });
    const summary = await runInteractiveInstaller({
      context,
      options: { yes: true, verify: false },
      ui,
      env: { HOME: home },
      platform: "linux",
      verify: false,
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.ok, false);
    assert.equal(ui.calls.cancels.length, 1);
    assert.equal(ui.calls.texts.length, 0);
  });

  await t.test("declining the final confirmation writes no files", async () => {
    const freshHome = await tempDir(t, "orrery-installer-tui-decline-");
    const configFile = join(freshHome, "config.json");
    const ui = mockUi({
      chosen: ["cursor"],
      confirmations: [false],
      textValue: "https://orrery.example.com",
      passwordValue: "orrery-declined-secret",
    });
    const context = await makeContext({ detected: [] });
    const summary = await runInteractiveInstaller({
      context,
      options: { verify: false },
      ui,
      env: { HOME: freshHome },
      platform: "linux",
      configFile,
      verify: false,
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.ok, false);
    assert.equal(ui.calls.confirms.length, 1);
    assert.equal(existsSync(configFile), false, "declining must not write config.json");
    assert.equal(existsSync(join(freshHome, "agent.key")), false,
      "declining must not write the API key");
  });

  await t.test("honors supplied --url and --key-env without prompting", async () => {
    const freshHome = await tempDir(t, "orrery-installer-tui-flags-");
    const configFile = join(freshHome, "config.json");
    const suppliedSecret = "orr_ak_supplied_flag_secret";
    const ui = mockUi({ chosen: ["cursor"], confirmations: [true] });
    const context = await makeContext({ detected: [] });
    const summary = await runInteractiveInstaller({
      context,
      options: {
        url: "https://provided.example.com",
        keyEnv: "ORRERY_PROVIDED_KEY",
        verify: false,
      },
      ui,
      env: { HOME: freshHome, ORRERY_PROVIDED_KEY: suppliedSecret },
      platform: "linux",
      configFile,
      verify: false,
    });
    assert.equal(summary.ok, true);
    assert.equal(ui.calls.texts.length, 0, "--url must not be prompted again");
    assert.equal(ui.calls.passwords.length, 0, "--key-env must not be prompted again");
    assert.equal(ui.calls.confirms.length, 1, "only the final confirmation is asked");
    assert.equal((await stat(configFile)).mode & 0o777, 0o600);
    const config = JSON.parse(await readFile(configFile, "utf8"));
    assert.equal(config.url, "https://provided.example.com/");
    assert.equal(summary.credentials.source, "config");
    assert.ok(!JSON.stringify(summary).includes(suppliedSecret));
  });

  await t.test("prompts for URL and key, writes 0600 credentials, and logs no secret", async () => {
    const freshHome = await tempDir(t, "orrery-installer-tui-fresh-");
    const configFile = join(freshHome, "config.json");
    const freshSecret = "orrery-tui-fresh-secret";
    const ui = mockUi({
      chosen: ["cursor"],
      confirmations: [true],
      textValue: "https://orrery.example.com/base",
      passwordValue: freshSecret,
    });
    const context = await makeContext({ detected: [] });
    const summary = await runInteractiveInstaller({
      context,
      options: { verify: false },
      ui,
      env: { HOME: freshHome },
      platform: "linux",
      configFile,
      verify: false,
    });
    assert.equal(summary.ok, true);
    assert.equal(ui.calls.texts.length, 1);
    assert.equal(ui.calls.passwords.length, 1);
    assert.equal((await stat(configFile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(freshHome, "agent.key"))).mode & 0o777, 0o600);
    const config = JSON.parse(await readFile(configFile, "utf8"));
    assert.equal(config.url, "https://orrery.example.com/base");
    assert.ok(!JSON.stringify(config).includes(freshSecret));
    const rendered = [
      ...ui.calls.notes.map((entry) => entry.message),
      ...ui.calls.logs,
      ...ui.calls.outros,
    ].join("\n");
    assert.ok(!rendered.includes(freshSecret));
    assert.ok(!JSON.stringify(summary).includes(freshSecret));
  });
});

test("subcommands add, remove, set-url, and config streamline ongoing management", async (t) => {
  await t.test("parseArgs supports add/install, remove/uninstall, set-url, and config", () => {
    const added = parseArgs(["add", "claude-code", "hermes", "--dry-run"]);
    assert.equal(added.ok, true);
    assert.equal(added.options.command, "install");
    assert.deepEqual(added.options.harnesses, ["claude-code", "hermes"]);

    const removed = parseArgs(["uninstall", "hermes,codex", "--yes"]);
    assert.equal(removed.ok, true);
    assert.equal(removed.options.command, "remove");
    assert.deepEqual(removed.options.harnesses, ["hermes", "codex"]);

    const setUrl = parseArgs(["set-url", "https://new.orrery.example.com"]);
    assert.equal(setUrl.ok, true);
    assert.equal(setUrl.options.command, "set-url");
    assert.equal(setUrl.options.url, "https://new.orrery.example.com");

    const missingUrl = parseArgs(["set-url"]);
    assert.equal(missingUrl.ok, false);

    const badHarness = parseArgs(["remove", "not-a-harness"]);
    assert.equal(badHarness.ok, false);
  });

  await t.test("all ten Harness adapters plan clean native or manual uninstalls", async () => {
    const dir = await tempDir(t, "orrery-installer-uninstall-");
    const packageRoot = join(dir, "installer");
    for (const id of HARNESS_IDS) {
      await mkdir(join(packageRoot, "bundles", id), { recursive: true });
    }
    const bundledCtx = await makeContext({
      detected: HARNESS_IDS,
      packageRoot,
      repoRoot: join(dir, "missing"),
    });
    const expectedBundled = {
      "claude-code": ["claude", "plugin", "uninstall", "orrery@forge-orbit"],
      codex: ["codex", "plugin", "remove", "orrery@forge-orbit"],
      devin: ["devin", "plugins", "remove", "orrery", "--yes"],
      "devin-cloud": ["devin", "plugins", "remove", "orrery-cloud", "--yes"],
      "gemini-cli": ["gemini", "extensions", "uninstall", "orrery"],
      antigravity: ["agy", "plugin", "uninstall", "orrery"],
      pi: ["pi", "remove", join(packageRoot, "bundles", "pi")],
      hermes: ["hermes", "plugins", "remove", "orrery"],
    };
    for (const [id, argv] of Object.entries(expectedBundled)) {
      const plan = await getHarness(id).planUninstall(bundledCtx);
      assert.equal(plan.mode, "commands");
      assert.deepEqual(plan.commands.map((c) => [c.command, ...c.args]), [argv]);
    }
    assert.equal((await getHarness("cursor").planUninstall(bundledCtx)).mode, "manual");
    assert.equal((await getHarness("opencode").planUninstall(bundledCtx)).mode, "manual");

    const remoteCtx = await makeContext({ detected: ["opencode", "pi"], source: "remote" });
    assert.deepEqual(
      (await getHarness("opencode").planUninstall(remoteCtx)).commands.map((c) => [c.command, ...c.args]),
      [["opencode", "plugin", "remove", "@forge-orbit/opencode-orrery"]],
    );
    assert.deepEqual(
      (await getHarness("pi").planUninstall(remoteCtx)).commands.map((c) => [c.command, ...c.args]),
      [["pi", "remove", "npm:@forge-orbit/pi-orrery"]],
    );
  });

  await t.test("CLI remove uninstalls selected Harnesses without touching config.json", async () => {
    const home = await tempDir(t, "orrery-cli-remove-");
    const runs = [];
    const out = collector();
    const err = collector();
    const code = await runCli(["remove", "hermes", "codex", "--json"], {
      env: { HOME: home },
      platform: "linux",
      stdout: out.stream,
      stderr: err.stream,
      which: async (name) => `/usr/bin/${name}`,
      runCommand: async (planned) => {
        runs.push([planned.command, ...planned.args]);
      },
    });
    assert.equal(code, 0, err.text());
    const payload = JSON.parse(out.text());
    assert.equal(payload.ok, true);
    assert.equal(payload.command, "remove");
    assert.deepEqual(payload.removed, ["hermes", "codex"]);
    assert.deepEqual(runs, [
      ["hermes", "plugins", "remove", "orrery"],
      ["codex", "plugin", "remove", "orrery@forge-orbit"],
    ]);
  });

  await t.test("CLI set-url updates URL while preserving existing agent.key and verifies /mcp", async () => {
    const home = await tempDir(t, "orrery-cli-seturl-");
    const configPath = join(home, ".config", "orrery", "config.json");
    const secret = "orr_ak_keep_existing_key_12345";
    await writeConfigCredentials({
      url: "https://old.orrery.example.com",
      key: secret,
      configPath,
      platform: "linux",
      env: { HOME: home },
    });

    const verified = [];
    const out = collector();
    const err = collector();
    const code = await runCli(
      ["set-url", "https://new.orrery.example.com/app", "--config-file", configPath, "--json"],
      {
        env: { HOME: home },
        platform: "linux",
        stdout: out.stream,
        stderr: err.stream,
        verifyConnectivity: async ({ credentials }) => {
          verified.push({ url: credentials.url, key: credentials.key });
          return { ok: true, protocolVersion: "2025-03-26", toolCount: 39, tools: [] };
        },
      },
    );
    assert.equal(code, 0, err.text());
    const payload = JSON.parse(out.text());
    assert.equal(payload.ok, true);
    assert.equal(payload.command, "set-url");
    assert.equal(payload.credentials.url, "https://new.orrery.example.com/app");
    assert.equal(payload.credentials.wroteKey, false);
    assert.ok(!out.text().includes(secret), "set-url must never echo the key");
    assert.deepEqual(verified, [{ url: "https://new.orrery.example.com/app", key: secret }]);
    const saved = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(saved.url, "https://new.orrery.example.com/app");
    assert.equal(saved.apiKeyFile, "agent.key");
  });

  await t.test("CLI config rotates only the key when --url is omitted", async () => {
    const home = await tempDir(t, "orrery-cli-config-key-");
    const configPath = join(home, ".config", "orrery", "config.json");
    await writeConfigCredentials({
      url: "https://stable.orrery.example.com",
      key: "orr_ak_old_secret",
      configPath,
      platform: "linux",
      env: { HOME: home },
    });
    const newSecret = "orr_ak_rotated_secret_67890";
    const out = collector();
    const err = collector();
    const code = await runCli(
      ["config", "--key-env", "NEW_KEY", "--config-file", configPath, "--no-verify", "--json"],
      {
        env: { HOME: home, NEW_KEY: newSecret },
        platform: "linux",
        stdout: out.stream,
        stderr: err.stream,
      },
    );
    assert.equal(code, 0, err.text());
    const payload = JSON.parse(out.text());
    assert.equal(payload.ok, true);
    assert.equal(payload.credentials.url, "https://stable.orrery.example.com/");
    assert.equal(payload.credentials.wroteKey, true);
    assert.ok(!out.text().includes(newSecret));
    const keyContents = (await readFile(join(home, ".config", "orrery", "agent.key"), "utf8")).trim();
    assert.equal(keyContents, newSecret);
  });

  await t.test("interactive TUI action menu supports changing URL and removing Harnesses", async () => {
    const home = await tempDir(t, "orrery-tui-menu-");
    const configPath = join(home, ".config", "orrery", "config.json");
    const secret = "orr_ak_tui_menu_secret";
    await writeConfigCredentials({
      url: "https://before.example.com",
      key: secret,
      configPath,
      platform: "linux",
      env: { HOME: home },
    });

    // 1. Choose "config" from top-level menu, change URL, keep existing key
    const configUi = {
      ...mockUi({
        confirmations: [true, true],
        textValue: "https://after.example.com",
      }),
      async select() {
        return "config";
      },
    };
    const context = await makeContext({ detected: ["hermes"] });
    const configSummary = await runInteractiveInstaller({
      context,
      ui: configUi,
      env: { HOME: home },
      platform: "linux",
      configFile: configPath,
      verify: false,
    });
    assert.equal(configSummary.ok, true);
    assert.equal(configSummary.action, "config");
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).url, "https://after.example.com/");

    // 2. Choose "remove" from top-level menu, uninstall hermes
    const runs = [];
    const removeContext = await makeContext({
      detected: ["hermes"],
      run: async (planned) => runs.push([planned.command, ...planned.args]),
    });
    const removeUi = {
      ...mockUi({ chosen: ["hermes"], confirmations: [true] }),
      async select() {
        return "remove";
      },
    };
    const removeSummary = await runInteractiveInstaller({
      context: removeContext,
      ui: removeUi,
      env: { HOME: home },
      platform: "linux",
      configFile: configPath,
      verify: false,
    });
    assert.equal(removeSummary.ok, true);
    assert.equal(removeSummary.action, "remove");
    assert.deepEqual(runs, [["hermes", "plugins", "remove", "orrery"]]);
  });
});

test("installer writes orrery-workflow into ~/.agents/skills and symlinks each Harness skills folder", async (t) => {
  const canonicalSource = await readFile(BUNDLED_SKILL_FILE, "utf8");

  await t.test("installs canonical skill and relative POSIX symlinks for all nine local Harnesses", async () => {
    const home = await tempDir(t, "orrery-skills-all-");
    const env = { HOME: home };
    const result = await installSkills({
      harnesses: [...SKILL_HARNESS_IDS, "devin-cloud"],
      env,
      platform: "linux",
    });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    const expectedCanonicalDir = join(home, ".agents", "skills", SKILL_NAME);
    const expectedCanonicalFile = join(expectedCanonicalDir, "SKILL.md");
    assert.equal(result.canonicalDir, expectedCanonicalDir);
    assert.equal(result.canonicalFile, expectedCanonicalFile);
    assert.equal(await readFile(expectedCanonicalFile, "utf8"), canonicalSource);

    const expectedDirs = {
      "claude-code": join(home, ".claude", "skills", SKILL_NAME),
      codex: join(home, ".codex", "skills", SKILL_NAME),
      cursor: join(home, ".cursor", "skills", SKILL_NAME),
      devin: join(home, ".config", "devin", "skills", SKILL_NAME),
      "gemini-cli": join(home, ".gemini", "skills", SKILL_NAME),
      antigravity: join(home, ".gemini", "config", "skills", SKILL_NAME),
      pi: join(home, ".pi", "agent", "skills", SKILL_NAME),
      opencode: join(home, ".config", "opencode", "skills", SKILL_NAME),
      hermes: join(home, ".hermes", "skills", SKILL_NAME),
    };
    assert.equal(harnessSkillDir("devin-cloud", { env, platform: "linux" }), null);
    assert.equal(result.links.length, SKILL_HARNESS_IDS.length);

    for (const [id, linkPath] of Object.entries(expectedDirs)) {
      const entry = result.links.find((item) => item.harness === id);
      assert.ok(entry, `missing link record for ${id}`);
      assert.equal(entry.action, "symlinked");
      assert.equal(entry.path, linkPath);
      const stats = await lstat(linkPath);
      assert.equal(stats.isSymbolicLink(), true, `${id} skill path must be a symlink`);
      const target = await readlink(linkPath);
      assert.equal(target.startsWith(".."), true, `${id} POSIX symlink should be relative, got ${target}`);
      assert.equal(await readFile(join(linkPath, "SKILL.md"), "utf8"), canonicalSource);
    }

    // Re-running is idempotent and leaves existing matching symlinks unchanged.
    const repeat = await installSkills({
      harnesses: ["claude-code", "pi"],
      env,
      platform: "linux",
    });
    assert.deepEqual(
      repeat.links.map((item) => item.action),
      ["unchanged", "unchanged"],
    );
  });

  await t.test("relinks stale symlinks, preserves non-symlink directories, and honors Windows junctions", async () => {
    const home = await tempDir(t, "orrery-skills-edge-");
    const env = { HOME: home };

    // Stale symlink in ~/.claude/skills/orrery-workflow gets relinked.
    const claudeSkills = join(home, ".claude", "skills");
    await mkdir(claudeSkills, { recursive: true });
    await symlink("/nonexistent/old-skill", join(claudeSkills, SKILL_NAME));

    // Real user directory in ~/.cursor/skills/orrery-workflow is left untouched.
    const cursorCustomDir = join(home, ".cursor", "skills", SKILL_NAME);
    await mkdir(cursorCustomDir, { recursive: true });
    await writeFile(join(cursorCustomDir, "SKILL.md"), "custom user skill\n");

    const result = await installSkills({
      harnesses: ["claude-code", "cursor"],
      env,
      platform: "linux",
    });
    assert.equal(result.ok, true);
    assert.equal(result.links.find((item) => item.harness === "claude-code")?.action, "relinked");
    assert.equal(result.links.find((item) => item.harness === "cursor")?.action, "skipped");
    assert.equal(result.warnings.length, 1);
    assert.equal(await readFile(join(cursorCustomDir, "SKILL.md"), "utf8"), "custom user skill\n");
    assert.equal(await readFile(join(claudeSkills, SKILL_NAME, "SKILL.md"), "utf8"), canonicalSource);

    // Windows uses %USERPROFILE%\.agents\skills and directory junctions.
    const winEnv = {
      USERPROFILE: "C:\\Users\\Alice",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    };
    const calls = [];
    const winResult = await installSkills({
      harnesses: ["claude-code", "opencode"],
      env: winEnv,
      platform: "win32",
      fs: {
        async readFile() {
          return canonicalSource;
        },
        async mkdir(path) {
          calls.push(["mkdir", path]);
        },
        async writeFile(path) {
          calls.push(["writeFile", path]);
        },
        async lstat() {
          const error = new Error("ENOENT");
          error.code = "ENOENT";
          throw error;
        },
        async symlink(target, path, type) {
          calls.push(["symlink", target, path, type]);
        },
      },
    });
    assert.equal(winResult.ok, true);
    assert.equal(
      canonicalSkillDir({ env: winEnv, platform: "win32" }),
      "C:\\Users\\Alice\\.agents\\skills\\orrery-workflow",
    );
    assert.deepEqual(
      calls.filter(([op]) => op === "symlink"),
      [
        [
          "symlink",
          "C:\\Users\\Alice\\.agents\\skills\\orrery-workflow",
          "C:\\Users\\Alice\\.claude\\skills\\orrery-workflow",
          "junction",
        ],
        [
          "symlink",
          "C:\\Users\\Alice\\.agents\\skills\\orrery-workflow",
          "C:\\Users\\Alice\\AppData\\Roaming\\opencode\\skills\\orrery-workflow",
          "junction",
        ],
      ],
    );
  });

  await t.test("CLI install and remove manage ~/.agents/skills and Harness symlinks cleanly", async () => {
    const home = await tempDir(t, "orrery-skills-cli-");
    const configFile = join(home, "config.json");
    const env = { HOME: home, ORRERY_TEST_KEY: "orr_ak_skill_cli_secret" };

    // Dry-run plans canonical write and symlinks without touching disk.
    const dryOut = collector();
    const dryErr = collector();
    const dryCode = await runCli(
      [
        "--harness", "claude-code,codex",
        "--url", "https://orrery.example.com",
        "--key-env", "ORRERY_TEST_KEY",
        "--config-file", configFile,
        "--dry-run",
        "--no-verify",
        "--json",
      ],
      {
        env,
        platform: "linux",
        stdout: dryOut.stream,
        stderr: dryErr.stream,
        which: async () => "/fake/bin/cli",
        runCommand: async () => ({ code: 0 }),
      },
    );
    assert.equal(dryCode, 0, dryErr.text());
    const dryPayload = JSON.parse(dryOut.text());
    assert.equal(dryPayload.skills.dryRun, true);
    assert.equal(dryPayload.skills.links.length, 2);
    assert.equal(existsSync(join(home, ".agents")), false);
    assert.equal(existsSync(join(home, ".claude")), false);
    assert.equal(existsSync(join(home, ".codex")), false);

    // Real install writes ~/.agents/skills/orrery-workflow and symlinks both Harnesses.
    const addOut = collector();
    const addErr = collector();
    const addCode = await runCli(
      [
        "--harness", "claude-code,codex",
        "--url", "https://orrery.example.com",
        "--key-env", "ORRERY_TEST_KEY",
        "--config-file", configFile,
        "--no-verify",
        "--json",
      ],
      {
        env,
        platform: "linux",
        stdout: addOut.stream,
        stderr: addErr.stream,
        which: async () => "/fake/bin/cli",
        runCommand: async () => ({ code: 0 }),
      },
    );
    assert.equal(addCode, 0, addErr.text());
    const addPayload = JSON.parse(addOut.text());
    assert.equal(addPayload.skills.ok, true);
    assert.equal(existsSync(join(home, ".agents", "skills", SKILL_NAME, "SKILL.md")), true);
    assert.equal((await lstat(join(home, ".claude", "skills", SKILL_NAME))).isSymbolicLink(), true);
    assert.equal((await lstat(join(home, ".codex", "skills", SKILL_NAME))).isSymbolicLink(), true);

    // Removing claude-code removes only ~/.claude symlink and keeps ~/.agents/skills for codex.
    const remOneOut = collector();
    const remOneErr = collector();
    const remOneCode = await runCli(
      ["remove", "claude-code", "--json"],
      {
        env,
        platform: "linux",
        stdout: remOneOut.stream,
        stderr: remOneErr.stream,
        which: async () => "/fake/bin/cli",
        runCommand: async () => ({ code: 0 }),
      },
    );
    assert.equal(remOneCode, 0, remOneErr.text());
    const remOnePayload = JSON.parse(remOneOut.text());
    assert.equal(remOnePayload.skills.canonicalAction, "kept");
    assert.equal(existsSync(join(home, ".claude", "skills", SKILL_NAME)), false);
    assert.equal(existsSync(join(home, ".agents", "skills", SKILL_NAME, "SKILL.md")), true);

    // Removing the last Harness (codex) cleans up ~/.codex symlink AND ~/.agents/skills/orrery-workflow.
    const remTwoOut = collector();
    const remTwoErr = collector();
    const remTwoCode = await runCli(
      ["remove", "codex", "--json"],
      {
        env,
        platform: "linux",
        stdout: remTwoOut.stream,
        stderr: remTwoErr.stream,
        which: async () => "/fake/bin/cli",
        runCommand: async () => ({ code: 0 }),
      },
    );
    assert.equal(remTwoCode, 0, remTwoErr.text());
    const remTwoPayload = JSON.parse(remTwoOut.text());
    assert.equal(remTwoPayload.skills.canonicalAction, "removed");
    assert.equal(existsSync(join(home, ".codex", "skills", SKILL_NAME)), false);
    assert.equal(existsSync(join(home, ".agents", "skills", SKILL_NAME)), false);
  });
});
