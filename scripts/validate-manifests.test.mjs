// Seam 3: marketplace catalogs, harness manifests, hook and MCP configs, and
// byte-for-byte parity between the canonical shared runtime and every bundled
// copy inside a Bridge Integration.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SHARED_MODULES, bridgeIntegrations } from "./sync-shared.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function readJson(relPath) {
  const full = resolve(ROOT, relPath);
  assert.ok(existsSync(full), `expected file to exist: ${relPath}`);
  return JSON.parse(readFileSync(full, "utf8"));
}

function readText(relPath) {
  const full = resolve(ROOT, relPath);
  assert.ok(existsSync(full), `expected file to exist: ${relPath}`);
  return readFileSync(full, "utf8");
}

function assertHookCommands(entrySource, rootVariable) {
  const hooks = readJson(`${entrySource}/hooks/hooks.json`);
  assert.ok(hooks.hooks && Object.keys(hooks.hooks).length > 0, "expected hooks entries");
  for (const [eventName, groups] of Object.entries(hooks.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.equal(hook.type, "command", `${eventName} hook must be a command`);
        assert.ok(
          hook.command.includes(`${rootVariable}/scripts/report-hook.mjs`),
          `${eventName} hook must reference ${rootVariable}/scripts/report-hook.mjs`,
        );
        assert.match(
          hook.command,
          /--stdout=(none|empty-json|permission-allow|decision-allow)\b/,
          `${eventName} hook must declare an explicit stdout mode`,
        );
      }
    }
  }
  assert.ok(existsSync(resolve(ROOT, entrySource, "scripts/report-hook.mjs")));
}

test("Claude Code marketplace and plugin manifests are valid and consistent", () => {
  const marketplace = readJson(".claude-plugin/marketplace.json");
  assert.equal(marketplace.name, "forge-orbit");
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  for (const entry of marketplace.plugins) {
    assert.equal(entry.name, "orrery");
    assert.equal(typeof entry.source, "string");
    const pluginDir = resolve(ROOT, entry.source);
    assert.ok(existsSync(pluginDir), `plugin source missing: ${entry.source}`);

    const manifest = readJson(`${entry.source}/.claude-plugin/plugin.json`);
    assert.equal(manifest.name, entry.name);
    assert.equal(manifest.version, entry.version);

    const mcp = readJson(`${entry.source}/.mcp.json`);
    assert.ok(mcp.mcpServers && mcp.mcpServers.orrery, "expected mcpServers.orrery");

    assertHookCommands(entry.source, "${CLAUDE_PLUGIN_ROOT}");
  }
});

test("Codex marketplace and plugin manifests are valid and consistent", () => {
  const marketplace = readJson(".agents/plugins/marketplace.json");
  assert.equal(marketplace.name, "forge-orbit");
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  for (const entry of marketplace.plugins) {
    assert.equal(entry.name, "orrery");
    assert.equal(entry.source?.source, "local");
    assert.equal(typeof entry.source?.path, "string");
    const pluginDir = resolve(ROOT, entry.source.path);
    assert.ok(existsSync(pluginDir), `plugin source missing: ${entry.source.path}`);

    const manifest = readJson(`${entry.source.path}/.codex-plugin/plugin.json`);
    assert.equal(manifest.name, entry.name);
    assert.equal(manifest.version, entry.version);
    assert.equal(manifest.mcpServers, "./.mcp.json");
    assert.equal(manifest.hooks, "./hooks/hooks.json");

    const mcp = readJson(`${entry.source.path}/${manifest.mcpServers}`);
    assert.ok(mcp.mcpServers && mcp.mcpServers.orrery, "expected mcpServers.orrery");
    for (const name of [
      "ORRERY_URL",
      "ORRERY_API_KEY",
      "ORRERY_API_KEY_FILE",
      "ORRERY_AGENT_KEY",
      "ORRERY_AGENT_KEY_FILE",
      "ORRERY_CONFIG_FILE",
      "XDG_CONFIG_HOME",
      "APPDATA",
    ]) {
      assert.ok(
        mcp.mcpServers.orrery.env_vars?.includes(name),
        `Codex must forward ${name} past its environment allowlist`,
      );
    }

    assertHookCommands(entry.source.path, "${PLUGIN_ROOT}");
  }
});

test("every Bridge Integration carries the same MCP transport", async () => {
  const ids = await bridgeIntegrations();
  for (const required of ["claude-code", "codex", "gemini-cli"]) {
    assert.ok(ids.includes(required), `${required} must be a Bridge Integration`);
  }
  const transports = ids.map((id) => ({
    id,
    bytes: readFileSync(resolve(ROOT, "harnesses", id, "scripts", "mcp-stdio.mjs")),
  }));
  const [first, ...rest] = transports;
  for (const { id, bytes } of rest) {
    assert.deepEqual(bytes, first.bytes, `${id} MCP transport differs from ${first.id}`);
  }
});

test("Gemini CLI extension manifest is valid and forwards every credential past the sanitizer", () => {
  const source = "harnesses/gemini-cli";
  const { version } = readJson("package.json");
  const manifest = readJson(`${source}/gemini-extension.json`);

  assert.equal(manifest.name, "orrery");
  assert.equal(manifest.version, version, "the extension version must match the repository version");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim() !== "", "the extension needs a description");

  // Gemini CLI hands an extension only the safe variables plus the `envVar`s
  // declared here, so an undeclared credential variable never reaches a hook.
  const settings = new Map(manifest.settings.map((setting) => [setting.envVar, setting]));
  for (const envVar of ["ORRERY_URL", "ORRERY_API_KEY", "ORRERY_API_KEY_FILE", "ORRERY_CONFIG_FILE"]) {
    const setting = settings.get(envVar);
    assert.ok(setting, `settings must declare ${envVar} so Gemini CLI allowlists it`);
    assert.equal(typeof setting.name, "string");
    assert.ok(setting.name.trim() !== "", `${envVar} needs a display name`);
    assert.equal(typeof setting.description, "string");
    assert.ok(setting.description.trim() !== "", `${envVar} needs a description`);
  }
  assert.equal(settings.get("ORRERY_API_KEY").sensitive, true,
    "the API key must be stored in the OS keychain, not in a plain .env");

  // Gemini CLI redacts `*KEY*`/`*TOKEN*`-shaped variables from an MCP server's
  // inherited environment unless the server's `env` block forwards them.
  const server = manifest.mcpServers?.orrery;
  assert.ok(server, "expected mcpServers.orrery");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${extensionPath}/scripts/mcp-stdio.mjs"]);
  assert.equal(server.cwd, "${extensionPath}");
  assert.equal(server.timeout, 600_000, "the inbox wait needs Gemini CLI's 10-minute budget");
  assert.equal(server.trust, undefined, "extension manifests disallow `trust`");
  for (const name of [
    "ORRERY_URL",
    "ORRERY_API_KEY",
    "ORRERY_API_KEY_FILE",
    "ORRERY_AGENT_KEY",
    "ORRERY_AGENT_KEY_FILE",
    "ORRERY_CONFIG_FILE",
    "XDG_CONFIG_HOME",
    "APPDATA",
  ]) {
    assert.equal(server.env?.[name], `$${name}`, `${name} must be forwarded with $VARIABLE syntax`);
  }

  assertHookCommands(source, "${extensionPath}");
});

test("Gemini CLI hooks config uses millisecond timeouts and never hooks the streaming AfterModel event", () => {
  const source = "harnesses/gemini-cli";
  const hooks = readJson(`${source}/hooks/hooks.json`);

  assert.deepEqual(Object.keys(hooks.hooks).toSorted(), [
    "AfterAgent",
    "AfterTool",
    "BeforeAgent",
    "BeforeModel",
    "BeforeTool",
    "PreCompress",
    "SessionEnd",
    "SessionStart",
  ]);
  assert.ok(!Object.hasOwn(hooks.hooks, "AfterModel"),
    "AfterModel fires once per streaming chunk and must never be hooked");

  for (const [eventName, groups] of Object.entries(hooks.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.equal(hook.type, "command", `${eventName} hook must be a command`);
        // Gemini CLI hook timeouts are milliseconds (default 60000), so a
        // seconds-shaped value would be an order of magnitude too short.
        assert.equal(typeof hook.timeout, "number", `${eventName} must declare a timeout`);
        assert.ok(Number.isInteger(hook.timeout) && hook.timeout >= 1000 && hook.timeout <= 60_000,
          `${eventName} timeout must be milliseconds, got ${hook.timeout}`);
        assert.match(hook.command, /--stdout=empty-json\b/,
          `${eventName} must declare the empty-JSON stdout contract`);
        assert.ok(hook.command.includes("${extensionPath}/scripts/report-hook.mjs"),
          `${eventName} must resolve the hook script through \${extensionPath}`);
      }
    }
  }
});

test("Gemini CLI ships a square 1:1 logo and a README", () => {
  const source = "harnesses/gemini-cli";
  for (const asset of ["assets/logo.svg", "README.md", "hooks/hooks.json", "gemini-extension.json"]) {
    assert.ok(existsSync(resolve(ROOT, source, asset)), `expected ${source}/${asset} to exist`);
  }

  const logo = readText(`${source}/assets/logo.svg`);
  assert.match(logo, /<svg\b/);
  assert.match(logo, /viewBox="0 0 128 128"/, "the logo must be a 1:1 square");
  assert.ok(!/<image\b/.test(logo), "the logo must stay crisp vector art");

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /gemini extensions install \.\/harnesses\/gemini-cli/);
  assert.match(readme, /gemini extensions config orrery/);
  assert.match(readme, /sanitiz/i);
  assert.match(readme, /config\.json/);
  // Hooks only see the four canonical settings variables; the agent-key alias
  // is forwarded to the MCP server only.
  assert.match(readme, /the MCP transport also accepts `ORRERY_AGENT_KEY`/,
    "the README must scope the ORRERY_AGENT_KEY alias to the MCP transport");
  assert.match(readme, /agent-key aliases are honoured by the MCP transport only, not by hooks/);
});

test("every Bridge Integration bundles a byte-for-byte copy of the shared runtime", async () => {
  const ids = await bridgeIntegrations();
  for (const required of ["claude-code", "codex", "gemini-cli"]) {
    assert.ok(ids.includes(required), `${required} must be a Bridge Integration`);
  }
  for (const name of SHARED_MODULES) {
    const canonical = readFileSync(resolve(ROOT, "shared", name));
    for (const id of ids) {
      const bundled = resolve(ROOT, "harnesses", id, "scripts", name);
      assert.ok(
        existsSync(bundled),
        `harnesses/${id}/scripts/${name} is missing; run \`node scripts/sync-shared.mjs\``,
      );
      assert.deepEqual(
        readFileSync(bundled),
        canonical,
        `harnesses/${id}/scripts/${name} drifted from shared/${name}; run \`node scripts/sync-shared.mjs\``,
      );
    }
  }
});

test("the shared runtime stays zero-dependency and free of duplicated plumbing", async () => {
  for (const id of await bridgeIntegrations()) {
    const hook = readText(`harnesses/${id}/scripts/report-hook.mjs`);
    assert.match(hook, /from "\.\/hook-runtime\.mjs"/, `${id} report-hook must use the shared hook runtime`);
    assert.ok(!/\bfetch\(/.test(hook), `${id} report-hook must not own transport`);
    assert.ok(!/node:fs/.test(hook), `${id} report-hook must not own stdin reading or key files`);

    const transport = readText(`harnesses/${id}/scripts/mcp-stdio.mjs`);
    assert.match(transport, /from "\.\/credentials\.mjs"/, `${id} mcp-stdio must use the shared credentials`);
    assert.ok(!/ORRERY_API_KEY/.test(transport), `${id} mcp-stdio must not read credentials itself`);
  }

  const runtime = readText("shared/hook-runtime.mjs");
  assert.match(runtime, /from "\.\/credentials\.mjs"/);
  assert.match(runtime, /redirect: "error"/);

  const transport = readText("shared/mcp-stdio.mjs");
  assert.match(transport, /redirect: "error"/);
  assert.match(transport, /!Number\.isFinite\(leaseExpiresAt\) \|\| leaseExpiresAt - Date\.now\(\) < 120_000/);

  for (const name of SHARED_MODULES) {
    const source = readText(`shared/${name}`);
    assert.ok(!/from "(?!node:|.\/)/.test(source), `shared/${name} must not import an external package`);
  }
  assert.deepEqual(Object.keys(readJson("package.json")).includes("dependencies"), false);
  assert.deepEqual(Object.keys(readJson("package.json")).includes("devDependencies"), false);
});

test("the test script covers every test file in the repository", () => {
  const { scripts } = readJson("package.json");
  assert.ok(scripts.test.includes("harnesses/*/scripts/*.test.mjs"));
  assert.ok(scripts.test.includes("scripts/*.test.mjs"));
  assert.ok(scripts.test.includes("shared/*.test.mjs"));
  assert.equal(scripts["sync:shared"], "node scripts/sync-shared.mjs");
});
