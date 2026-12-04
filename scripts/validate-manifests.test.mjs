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

// Antigravity's plugin schema is `additionalProperties: false` and its loader
// reads `mcp_config.json` and a root-level `hooks.json`, so a single wrong key
// or path silently disables a component. These are the only keys the strict
// schema allows for this plugin; anything else is a validation error.
const ANTIGRAVITY_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
]);
const ANTIGRAVITY_FLAT_EVENTS = ["SessionStart", "PreInvocation", "PostInvocation", "Stop"];
const ANTIGRAVITY_MATCHER_EVENTS = ["PreToolUse", "PostToolUse"];

/**
 * One event's handler list, whatever shape Antigravity requires for it: a flat
 * array for session, invocation, and stop events, or `{ matcher, hooks }`
 * wrappers for the two tool events.
 */
function antigravityHandlers(entries, event) {
  return ANTIGRAVITY_FLAT_EVENTS.includes(event)
    ? entries
    : entries.flatMap((wrapped) => wrapped.hooks);
}

test("Antigravity manifest conforms strictly to the Antigravity plugin schema", () => {
  const source = "harnesses/antigravity";
  const manifest = readJson(`${source}/plugin.json`);
  const { version: repoVersion } = readJson("package.json");

  for (const key of Object.keys(manifest)) {
    assert.ok(ANTIGRAVITY_MANIFEST_KEYS.has(key), `plugin.json must not declare ${key}`);
  }
  for (const key of ANTIGRAVITY_MANIFEST_KEYS) {
    assert.ok(Object.hasOwn(manifest, key), `plugin.json must declare ${key}`);
  }

  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  // `agy plugin validate --strict` and the Marketplace require lowercase kebab-case.
  assert.equal(manifest.name, "orrery");
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(manifest.displayName, "Orrery");
  assert.equal(manifest.version, repoVersion, "the plugin version must match the repository version");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim().length > 0);

  // Marketplace-ready branding: a bundled 1:1 square SVG, never a remote URL.
  assert.equal(manifest.logo, "assets/logo.svg");
  const logo = readText(`${source}/${manifest.logo}`);
  assert.match(logo, /<svg\b/, "the bundled logo must be an SVG document");
  assert.match(logo, /viewBox="0 0 128 128"/, "the logo must be a square 128x128 viewBox");
  const [, width, height] = /width="(\d+)"\s+height="(\d+)"/.exec(logo) ?? [];
  assert.ok(width !== undefined && width === height, "the logo must be 1:1");

  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
  for (const prompt of manifest.suggestedPrompts) {
    assert.match(prompt, /\S/, "a suggested prompt must not be blank");
  }

  assert.equal(manifest.author.name, "Forge Orbit");
  assert.match(manifest.author.url, /^https:\/\//);
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\//);
  assert.equal(manifest.license, "MIT");
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);
  for (const keyword of manifest.keywords) {
    assert.match(keyword, /^[a-z0-9-]+$/, `keyword ${keyword} must be lowercase`);
  }

  // The Marketplace renders README.md as the pre-install detail view.
  assert.ok(
    readText(`${source}/README.md`).trim().length > 0,
    "the plugin must ship a non-empty README.md",
  );
});

test("Antigravity MCP config launches the synced stdio proxy and eagerly loads the inbox wait tool", () => {
  const source = "harnesses/antigravity";
  // Antigravity reads `mcp_config.json`; a `.mcp.json` would be silently ignored.
  assert.equal(existsSync(resolve(ROOT, source, ".mcp.json")), false);

  const mcp = readJson(`${source}/mcp_config.json`);
  const server = mcp.mcpServers?.orrery;
  assert.ok(server, "expected mcpServers.orrery");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/scripts/mcp-stdio.mjs"]);
  // The inbox wait tool must stay inside Antigravity's default 180s per-tool budget.
  assert.equal(server.timeoutSeconds, 180);
  // Lazy loading costs an extra schema-discovery turn before the agent can wait.
  assert.equal(server.tools?.orrery_wait_for_input?.eager, true);
  assert.ok(existsSync(resolve(ROOT, source, "scripts/mcp-stdio.mjs")));
});

test("Antigravity root hooks.json uses a named group, flat vs wrapped arrays, and relative paths", () => {
  const source = "harnesses/antigravity";
  // Hooks live at the plugin root; `hooks/hooks.json` would never be loaded.
  assert.equal(existsSync(resolve(ROOT, source, "hooks", "hooks.json")), false);

  const config = readJson(`${source}/hooks.json`);
  assert.deepEqual(Object.keys(config), ["orrery"], "top-level keys are named hook groups");
  const group = config.orrery;
  assert.deepEqual(
    Object.keys(group).toSorted(),
    [...ANTIGRAVITY_FLAT_EVENTS, ...ANTIGRAVITY_MATCHER_EVENTS].toSorted(),
  );

  for (const event of ANTIGRAVITY_FLAT_EVENTS) {
    assert.ok(Array.isArray(group[event]) && group[event].length > 0, `${event} must declare handlers`);
    for (const handler of group[event]) {
      assert.ok(!Object.hasOwn(handler, "matcher"), `${event} takes a flat handler array`);
      assert.ok(!Object.hasOwn(handler, "hooks"), `${event} takes a flat handler array`);
    }
  }

  for (const event of ANTIGRAVITY_MATCHER_EVENTS) {
    assert.ok(Array.isArray(group[event]) && group[event].length > 0, `${event} must declare groups`);
    for (const wrapped of group[event]) {
      assert.equal(wrapped.matcher, "*", `${event} must match every tool`);
      assert.ok(Array.isArray(wrapped.hooks) && wrapped.hooks.length > 0);
    }
  }

  for (const [event, handlers] of Object.entries(group)) {
    for (const handler of antigravityHandlers(handlers, event)) {
      assert.equal(handler.type, "command", `${event} hook must be a command`);
      // Antigravity runs hook commands with cwd = <plugin-root>, so ${PLUGIN_ROOT}
      // must not appear and the script path must stay relative.
      assert.ok(
        !handler.command.includes("${PLUGIN_ROOT}"),
        `${event} hook must not use \${PLUGIN_ROOT}; cwd is already the plugin root`,
      );
      assert.match(
        handler.command,
        /^node \.\/scripts\/report-hook\.mjs --stdout=(empty-json|decision-allow)$/,
        `${event} hook must invoke ./scripts/report-hook.mjs with one explicit stdout mode`,
      );
      // Hooks are synchronous: a tight handler budget keeps reporting off the agent loop.
      assert.ok(Number.isInteger(handler.timeout) && handler.timeout > 0 && handler.timeout <= 5,
        `${event} hook timeout must be a positive integer of at most 5 seconds`);
    }
  }

  // `PreToolUse` gates tool execution, so it must answer allow JSON even on
  // empty or malformed stdin; every other event answers an empty JSON object.
  assert.match(group.PreToolUse[0].hooks[0].command, /--stdout=decision-allow$/);
  for (const event of [...ANTIGRAVITY_FLAT_EVENTS, "PostToolUse"]) {
    const [{ command }] = antigravityHandlers(group[event], event);
    assert.match(command, /--stdout=empty-json$/, `${event} must emit {}`);
  }

  assert.ok(existsSync(resolve(ROOT, source, "scripts/report-hook.mjs")));
});

test("every Bridge Integration carries the same MCP transport", async () => {
  const script = "scripts/mcp-stdio.mjs";
  const canonical = readFileSync(resolve(ROOT, "harnesses/claude-code", script));
  for (const id of await bridgeIntegrations()) {
    assert.deepEqual(
      readFileSync(resolve(ROOT, "harnesses", id, script)),
      canonical,
      `harnesses/${id}/${script} must match every other Bridge Integration`,
    );
  }
});

test("every Bridge Integration bundles a byte-for-byte copy of the shared runtime", async () => {
  const ids = await bridgeIntegrations();
  for (const required of ["antigravity", "claude-code", "codex"]) {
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
