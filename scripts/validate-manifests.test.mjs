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

/**
 * Collect every command declared in a Bridge Integration's real hooks config,
 * enforcing that Harness's own schema.
 *
 * Cursor's Grok Build plugin schema is flat: `event: [{ command, matcher? }]`.
 * Claude Code and Codex nest commands in named groups:
 * `event: [{ matcher?, hooks: [{ type: "command", command }] }]`. A Cursor
 * plugin that ships the nested wrapper parses as zero hooks at install time.
 */
function declaredHookCommands(entrySource, schema = "nested") {
  const config = readJson(`${entrySource}/hooks/hooks.json`);
  assert.ok(config.hooks && Object.keys(config.hooks).length > 0, "expected hooks entries");
  const commands = [];
  for (const [eventName, entries] of Object.entries(config.hooks)) {
    assert.ok(Array.isArray(entries) && entries.length > 0, `${eventName} must be a non-empty array`);
    for (const entry of entries) {
      assert.ok(entry !== null && typeof entry === "object" && !Array.isArray(entry),
        `${eventName} entries must be objects`);
      if (schema === "flat") {
        assert.ok(!Object.hasOwn(entry, "hooks"),
          `${eventName} must not use the nested { hooks: [...] } wrapper Cursor does not read`);
        assert.equal(typeof entry.command, "string", `${eventName} must declare a flat "command"`);
        commands.push({ eventName, command: entry.command });
        continue;
      }
      assert.ok(Array.isArray(entry.hooks) && entry.hooks.length > 0,
        `${eventName} must nest commands in { hooks: [...] }`);
      for (const hook of entry.hooks) {
        assert.equal(hook.type, "command", `${eventName} hook must be a command`);
        commands.push({ eventName, command: hook.command });
      }
    }
  }
  return commands;
}

function assertHookCommands(entrySource, rootVariable, schema = "nested") {
  for (const { eventName, command } of declaredHookCommands(entrySource, schema)) {
    assert.ok(
      command.includes(`${rootVariable}/scripts/report-hook.mjs`),
      `${eventName} hook must reference ${rootVariable}/scripts/report-hook.mjs`,
    );
    assert.match(
      command,
      /--stdout=(none|empty-json|permission-allow|decision-allow)\b/,
      `${eventName} hook must declare an explicit stdout mode`,
    );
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

test("Cursor Bridge Integration manifests are valid and consistent", () => {
  const marketplace = readJson(".cursor-plugin/marketplace.json");
  assert.equal(marketplace.name, "forge-orbit");
  assert.match(marketplace.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "a marketplace name must be kebab-case");
  assert.equal(marketplace.owner?.name, "Forge Orbit");
  assert.ok(marketplace.metadata?.description);
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  const packageVersion = readJson("package.json").version;

  for (const entry of marketplace.plugins) {
    assert.equal(entry.name, "orrery");
    assert.equal(typeof entry.source, "string");
    assert.equal(entry.source, "harnesses/cursor");
    const pluginDir = resolve(ROOT, entry.source);
    assert.ok(existsSync(pluginDir), `plugin source missing: ${entry.source}`);

    const manifest = readJson(`${entry.source}/.cursor-plugin/plugin.json`);
    assert.equal(manifest.name, entry.name);
    assert.equal(manifest.version, entry.version);
    assert.equal(manifest.version, packageVersion, "the plugin version must match the repository version");
    assert.ok(manifest.description);
    assert.ok(manifest.author?.name);
    assert.equal(manifest.license, "MIT");
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);

    // Branding: a bundled 1:1 square SVG that renders on light and dark themes.
    assert.equal(manifest.logo, "assets/logo.svg");
    assert.ok(existsSync(resolve(pluginDir, manifest.logo)), `logo missing: ${manifest.logo}`);
    const logo = readText(`${entry.source}/${manifest.logo}`);
    assert.match(logo, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(logo, /viewBox="0 0 128 128"/, "the logo must be a 1:1 square");
    assert.match(logo, /width="128"/);
    assert.match(logo, /height="128"/);
    assert.match(logo, /<\/svg>\s*$/);

    const mcp = readJson(`${entry.source}/${manifest.mcpServers}`);
    const server = mcp.mcpServers?.orrery;
    assert.ok(server, "expected mcpServers.orrery");
    assert.equal(server.type, "stdio");
    assert.equal(server.command, "node");
    assert.deepEqual(server.args, ["${CURSOR_PLUGIN_ROOT}/scripts/mcp-stdio.mjs"]);

    assertHookCommands(entry.source, "${CURSOR_PLUGIN_ROOT}", "flat");

    // Cursor uses camelCase Agents Window event names, and its permission hooks
    // fail closed on invalid or empty stdout, so the allow mode is mandatory.
    const hooksConfig = readJson(`${entry.source}/hooks/hooks.json`);
    assert.deepEqual(Object.keys(hooksConfig), ["hooks"],
      "Cursor's hook config declares only a hooks object");
    const hooks = hooksConfig.hooks;
    assert.deepEqual(Object.keys(hooks).toSorted(), [
      "beforeSubmitPrompt",
      "postToolUse",
      "postToolUseFailure",
      "preToolUse",
      "sessionEnd",
      "sessionStart",
      "stop",
      "subagentStart",
      "subagentStop",
    ]);
    const permissionEvents = new Set(["preToolUse", "subagentStart"]);
    for (const [event, entries] of Object.entries(hooks)) {
      assert.match(event, /^[a-z][A-Za-z]*$/, `${event} must be a camelCase Cursor event name`);
      const expected = permissionEvents.has(event) ? "permission-allow" : "empty-json";
      for (const entry of entries) {
        assert.equal(typeof entry.command, "string", `${event} must be a flat command entry`);
        assert.ok(!Object.hasOwn(entry, "hooks"),
          `${event} must not use the nested { hooks: [...] } wrapper Cursor does not read`);
        assert.ok(!Object.hasOwn(entry, "type"),
          `${event} must not declare Claude Code's "type" field`);
        assert.ok(
          entry.command.includes(`--stdout=${expected}`),
          `${event} must pass --stdout=${expected}`,
        );
        assert.ok(
          entry.command.includes("${CURSOR_PLUGIN_ROOT}/scripts/report-hook.mjs"),
          `${event} must resolve the script through the plugin root so a workspace-root cwd still works`,
        );
      }
    }

    // The README is the Marketplace onboarding surface, so it must cover the
    // Credential Source fallback and Cursor's surface limitations.
    const readme = readText(`${entry.source}/README.md`);
    assert.match(readme, /config\.json/, "the README must document the config.json Credential Source");
    assert.match(readme, /Cloud Agents/, "the README must document the Cloud Agents limitation");
    assert.match(readme, /Terminal UI/, "the README must document Terminal UI compatibility");
  }
});

test("every Bridge Integration carries the same MCP transport", async () => {
  const script = "scripts/mcp-stdio.mjs";
  const ids = await bridgeIntegrations();
  assert.ok(ids.length >= 3, "expected at least three Bridge Integrations");
  const canonical = readFileSync(resolve(ROOT, "shared", "mcp-stdio.mjs"));
  for (const id of ids) {
    assert.deepEqual(readFileSync(resolve(ROOT, "harnesses", id, script)), canonical, id);
  }
});

test("every Bridge Integration bundles a byte-for-byte copy of the shared runtime", async () => {
  const ids = await bridgeIntegrations();
  for (const required of ["claude-code", "codex", "cursor"]) {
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
