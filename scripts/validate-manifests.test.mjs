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

function assertHookCommands(entrySource, rootVariable, hooksPath = "hooks/hooks.json") {
  const config = readJson(`${entrySource}/${hooksPath}`);
  // Devin declares the event map at the top level of a plugin-root `hooks.json`;
  // Claude Code and Codex nest the same map under a `hooks` key.
  const hooks = config.hooks ?? config;
  assert.ok(hooks && Object.keys(hooks).length > 0, "expected hooks entries");
  for (const [eventName, groups] of Object.entries(hooks)) {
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

/** A bundled 1:1 marketplace icon: square viewBox, no external references. */
function assertLogo(entrySource) {
  const logo = readText(`${entrySource}/assets/logo.svg`);
  assert.match(logo, /<svg\b/, "logo must be an SVG document");
  assert.match(logo, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, "logo must declare the SVG namespace");
  assert.match(logo, /viewBox="0 0 128 128"/, "logo must use a 1:1 128x128 viewBox");
  const size = /viewBox="0 0 (\d+) (\d+)"/.exec(logo);
  assert.equal(size[1], size[2], "logo viewBox must be square");
  assert.ok(!/<image\b|\bhref=/.test(logo), "logo must not reference an external image");
}

/** Parse the YAML frontmatter of a SKILL.md into flat `key: value` pairs. */
function skillFrontmatter(relPath) {
  const text = readText(relPath);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(match !== null, `${relPath} must start with YAML frontmatter`);
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index > 0) fields[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { fields, body: text.slice(match[0].length) };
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
  const script = "scripts/mcp-stdio.mjs";
  const ids = await bridgeIntegrations();
  for (const required of ["claude-code", "codex", "devin"]) {
    assert.ok(ids.includes(required), `${required} must be a Bridge Integration`);
  }
  const [first, ...rest] = ids;
  const canonical = readFileSync(resolve(ROOT, "harnesses", first, script));
  for (const id of rest) {
    assert.deepEqual(
      readFileSync(resolve(ROOT, "harnesses", id, script)),
      canonical,
      `harnesses/${id}/${script} must carry the same transport as harnesses/${first}/${script}`,
    );
  }
});

test("both Devin Integrations ship a non-empty README", () => {
  for (const source of ["harnesses/devin", "harnesses/devin-cloud"]) {
    const readme = readText(`${source}/README.md`);
    assert.ok(readme.trim().length > 0, `${source}/README.md must not be empty`);
  }
});

test("Devin Local manifest, MCP config, plugin-root hooks, and branding are valid", () => {
  const { version } = readJson("package.json");
  const source = "harnesses/devin";

  const manifest = readJson(`${source}/.devin-plugin/plugin.json`);
  assert.equal(manifest.name, "orrery");
  assert.equal(manifest.version, version, "the plugin version must match the repository version");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0);
  assert.equal(manifest.license, "MIT");
  assert.equal(typeof manifest.author?.name, "string");
  assert.deepEqual(manifest.platforms, ["local"], "Devin Local targets the CLI and Desktop only");
  assert.equal(manifest.logo, "assets/logo.svg");
  assertLogo(source);

  const mcp = readJson(`${source}/.mcp.json`);
  const server = mcp.mcpServers?.orrery;
  assert.ok(server, "expected mcpServers.orrery");
  assert.equal(server.type, "stdio");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/scripts/mcp-stdio.mjs"]);

  // Devin reads a plugin's lifecycle hooks from `hooks.json` at the plugin root,
  // and the event map is the whole file: no `hooks` wrapper key.
  const hooks = readJson(`${source}/hooks.json`);
  assert.equal(hooks.hooks, undefined, "a Devin plugin-root hooks.json has no wrapper key");
  assert.deepEqual(Object.keys(hooks).toSorted(), [
    "PostCompaction",
    "PostToolUse",
    "PreToolUse",
    "SessionEnd",
    "SessionStart",
    "Stop",
    "UserPromptSubmit",
  ]);
  assertHookCommands(source, "${PLUGIN_ROOT}", "hooks.json");
  assert.ok(!existsSync(resolve(ROOT, source, "hooks/hooks.json")), "Devin hooks live at the plugin root");

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /devin plugins install forge-orbit\/orrery-integrations#harnesses\/devin/);
  assert.match(readme, /mcp__orrery__\*/, "the README must document MCP tool approval allowlisting");
  assert.match(readme, /config\.json/, "the README must document the config.json Credential Source");
});

test("Devin Cloud ships a secret-free remote MCP config and an Orrery workflow skill", () => {
  const { version } = readJson("package.json");
  const source = "harnesses/devin-cloud";

  const manifest = readJson(`${source}/.devin-plugin/plugin.json`);
  assert.equal(manifest.name, "orrery-cloud");
  assert.equal(manifest.version, version, "the plugin version must match the repository version");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0);
  assert.equal(manifest.license, "MIT");
  assert.equal(typeof manifest.author?.name, "string");
  assert.deepEqual(manifest.platforms, ["cloud"]);
  assert.equal(manifest.logo, "assets/logo.svg");
  assertLogo(source);
  assert.deepEqual(
    readFileSync(resolve(ROOT, source, "assets/logo.svg")),
    readFileSync(resolve(ROOT, "harnesses/devin/assets/logo.svg")),
    "both Devin Integrations bundle the same logo",
  );

  // Remote Streamable HTTP only: no stdio proxy, no bundled scripts, no hooks.
  const mcpText = readText(`${source}/.mcp.json`);
  const server = readJson(`${source}/.mcp.json`).mcpServers?.orrery;
  assert.ok(server, "expected mcpServers.orrery");
  assert.equal(server.url, "${ORRERY_URL}/mcp");
  assert.equal(server.headers?.Authorization, "Bearer ${ORRERY_TOKEN}");
  assert.equal(server.transport, undefined, "omitting transport selects Streamable HTTP");
  assert.equal(server.command, undefined, "Devin Cloud must not launch a stdio proxy");
  assert.equal(server.args, undefined, "Devin Cloud must not launch a stdio proxy");
  assert.ok(!existsSync(resolve(ROOT, source, "hooks.json")), "Devin Cloud ships no lifecycle hooks");
  assert.ok(!existsSync(resolve(ROOT, source, "scripts")), "Devin Cloud ships no local scripts");

  // Every credential is a Connect-sheet placeholder; nothing is hardcoded.
  assert.ok(!/orr_ak_[A-Za-z0-9_-]*/.test(mcpText), "an Orrery API key is hardcoded");
  for (const value of [server.url, ...Object.values(server.headers)]) {
    const stripped = value.replace(/\$\{[A-Z_]+\}/g, "");
    assert.ok(!/(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{12,}/.test(stripped),
      `MCP config value carries a literal secret: ${value}`);
  }

  const { fields, body } = skillFrontmatter(`${source}/skills/orrery-workflow/SKILL.md`);
  assert.deepEqual(Object.keys(fields).toSorted(), ["description", "name"],
    "the skill frontmatter must stay minimal");
  assert.equal(fields.name, "orrery-workflow", "the skill name must match its directory");
  assert.ok(fields.description.length > 0);
  for (const tool of ["orrery_run_checkin", "claim_issue", "ask_for_input", "stop_session"]) {
    assert.ok(body.includes(tool), `the skill must teach ${tool}`);
  }

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /Customize/, "the README must document Devin Cloud Customize setup");
  assert.match(readme, /Streamable HTTP/, "the README must explain the remote transport");
  assert.match(readme, /SessionEnd/, "the README must explain why Cloud has no local hooks");
});

test("every Bridge Integration bundles a byte-for-byte copy of the shared runtime", async () => {
  const ids = await bridgeIntegrations();
  for (const required of ["claude-code", "codex", "devin"]) {
    assert.ok(ids.includes(required), `${required} must be a Bridge Integration`);
  }
  assert.ok(
    !ids.includes("devin-cloud"),
    "devin-cloud is a Cloud MCP Integration, so `sync:shared` must leave it alone",
  );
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
