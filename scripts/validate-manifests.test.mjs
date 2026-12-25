// Seam 3: marketplace catalogs, harness manifests, hook and MCP configs, and
// byte-for-byte parity between the canonical shared runtime and every bundled
// copy inside a Bridge Integration.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  IN_PROCESS_SHARED_MODULES,
  INSTALLER_SHARED_MODULES,
  SHARED_MODULES,
  SHARED_SKILL_NAME,
  SHARED_SKILL_RELATIVE_PATH,
  bridgeIntegrations,
  inProcessIntegrations,
  installerPackageExists,
  jsInProcessIntegrations,
  pythonInProcessIntegrations,
} from "./sync-shared.mjs";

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

const ALL_BRIDGE_INTEGRATIONS = [
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "devin",
  "gemini-cli",
];
const ALL_IN_PROCESS_INTEGRATIONS = ["hermes", "opencode", "pi"];
const ALL_JS_IN_PROCESS_INTEGRATIONS = ["opencode", "pi"];
const ALL_PYTHON_IN_PROCESS_INTEGRATIONS = ["hermes"];

/**
 * Collect every command declared in a Bridge Integration's real hooks config,
 * enforcing that Harness's own schema.
 *
 * Cursor's Grok Build plugin schema is flat: `event: [{ command, matcher? }]`.
 * Devin declares its event map at the top level of a plugin-root `hooks.json`
 * (no `hooks` wrapper). Claude Code, Codex, and Gemini CLI nest commands in
 * `hooks.<event>: [{ matcher?, hooks: [{ type: "command", command }] }]`.
 */
function declaredHookCommands(entrySource, { schema = "nested", hooksPath = "hooks/hooks.json" } = {}) {
  const config = readJson(`${entrySource}/${hooksPath}`);
  const eventMap = config.hooks ?? config;
  assert.ok(eventMap && Object.keys(eventMap).length > 0, "expected hooks entries");
  const commands = [];
  for (const [eventName, entries] of Object.entries(eventMap)) {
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

function assertHookCommands(entrySource, rootVariable, options = {}) {
  for (const { eventName, command } of declaredHookCommands(entrySource, options)) {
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

/** A bundled 1:1 marketplace icon: square 128x128 viewBox, no external references. */
function assertLogo(entrySource, logoPath = "assets/logo.svg") {
  const logo = readText(`${entrySource}/${logoPath}`);
  assert.match(logo, /<svg\b/, "logo must be an SVG document");
  assert.match(logo, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, "logo must declare the SVG namespace");
  assert.match(logo, /viewBox="0 0 128 128"/, "logo must use a 1:1 128x128 viewBox");
  const size = /viewBox="0 0 (\d+) (\d+)"/.exec(logo);
  assert.equal(size[1], size[2], "logo viewBox must be square");
  assert.ok(!/<image\b|\bhref=/.test(logo), "logo must not reference an external image");
  return logo;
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
    assert.equal(manifest.skills, "./skills/");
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

    assertHookCommands(entry.source, "${CURSOR_PLUGIN_ROOT}", { schema: "flat" });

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
  assertHookCommands(source, "${PLUGIN_ROOT}", { hooksPath: "hooks.json" });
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
  for (const tool of [
    "orrery_run_checkin",
    "claim_issue",
    "report_progress",
    "list_knowledge",
    "create_knowledge",
    "update_knowledge",
    "ask_for_input",
    "stop_session",
  ]) {
    assert.ok(body.includes(tool), `the skill must teach ${tool}`);
  }
  for (const contract of [
    "planSteps",
    "plan_steps_source = 'mcp'",
    "stopRequestedAt",
    "stopReason",
    "question.authorizedFallback",
    "responseDeadlineAt",
    "questionDeadlineMinutes",
    "XXXX-XXXX",
    "/api/issues/{issueId}/work-sessions/renew",
    "\"review\"",
    "\"released\"",
  ]) {
    assert.ok(body.includes(contract), `the cloud skill must document ${contract}`);
  }
  assert.ok(!body.includes("question.fallback"), "the cloud skill must not reference question.fallback");
  assert.ok(!/optional[\s\S]{0,20}`proposedFallback`/.test(body), "proposedFallback is required, not optional");

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /Customize/, "the README must document Devin Cloud Customize setup");
  assert.match(readme, /Streamable HTTP/, "the README must explain the remote transport");
  assert.match(readme, /SessionEnd/, "the README must explain why Cloud has no local hooks");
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

  assertLogo(source);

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
  const logo = assertLogo(source, manifest.logo);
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
  const ids = await bridgeIntegrations();
  assert.deepEqual(ids, ALL_BRIDGE_INTEGRATIONS);
  const canonical = readFileSync(resolve(ROOT, "shared", "mcp-stdio.mjs"));
  for (const id of ids) {
    assert.deepEqual(readFileSync(resolve(ROOT, "harnesses", id, script)), canonical, id);
  }
});

test("every Bridge Integration bundles a byte-for-byte copy of the shared runtime", async () => {
  const ids = await bridgeIntegrations();
  assert.deepEqual(ids, ALL_BRIDGE_INTEGRATIONS);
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

test("every JS In-Process Integration bundles a byte-for-byte copy of the in-process core", async () => {
  const ids = await jsInProcessIntegrations();
  assert.deepEqual(ids, ALL_JS_IN_PROCESS_INTEGRATIONS);
  for (const name of IN_PROCESS_SHARED_MODULES) {
    const canonical = readFileSync(resolve(ROOT, "shared", name));
    for (const id of ids) {
      const bundled = resolve(ROOT, "harnesses", id, "src", "shared", name);
      assert.ok(
        existsSync(bundled),
        `harnesses/${id}/src/shared/${name} is missing; run \`node scripts/sync-shared.mjs\``,
      );
      assert.deepEqual(
        readFileSync(bundled),
        canonical,
        `harnesses/${id}/src/shared/${name} drifted from shared/${name}; run \`node scripts/sync-shared.mjs\``,
      );
    }
  }
});

test("every local Integration bundles a byte-for-byte copy of the canonical orrery-workflow skill", async () => {
  const canonicalRel = `shared/${SHARED_SKILL_RELATIVE_PATH}`;
  const { fields, body } = skillFrontmatter(canonicalRel);
  assert.deepEqual(Object.keys(fields).toSorted(), ["description", "name"],
    "the shared skill frontmatter must stay minimal");
  assert.equal(fields.name, SHARED_SKILL_NAME, "the skill name must match its directory");
  assert.ok(fields.description.length > 0);
  for (const tool of [
    "claim_issue",
    "update_issue",
    "report_progress",
    "list_knowledge",
    "create_knowledge",
    "update_knowledge",
    "ask_for_input",
    "orrery_wait_for_input",
    "stop_session",
  ]) {
    assert.ok(body.includes(tool), `the canonical skill must teach ${tool}`);
  }
  for (const contract of [
    "planSteps",
    "plan_steps_source = 'mcp'",
    "stopRequestedAt",
    "stopReason",
    "question.authorizedFallback",
    "responseDeadlineAt",
    "questionDeadlineMinutes",
    "XXXX-XXXX",
    "/api/issues/{issueId}/work-sessions/renew",
    "\"review\"",
    "\"released\"",
  ]) {
    assert.ok(body.includes(contract), `the canonical skill must document ${contract}`);
  }
  assert.ok(!body.includes("question.fallback"), "the canonical skill must not reference question.fallback");
  assert.ok(!/optional[\s\S]{0,20}`proposedFallback`/.test(body), "proposedFallback is required, not optional");

  const canonical = readFileSync(resolve(ROOT, canonicalRel));
  const localIntegrations = [
    ...await bridgeIntegrations(),
    ...await inProcessIntegrations(),
  ].toSorted();
  assert.deepEqual(
    localIntegrations,
    [...ALL_BRIDGE_INTEGRATIONS, ...ALL_IN_PROCESS_INTEGRATIONS].toSorted(),
  );
  for (const id of localIntegrations) {
    const bundled = resolve(ROOT, "harnesses", id, SHARED_SKILL_RELATIVE_PATH);
    assert.ok(
      existsSync(bundled),
      `harnesses/${id}/${SHARED_SKILL_RELATIVE_PATH} is missing; run \`node scripts/sync-shared.mjs\``,
    );
    assert.deepEqual(
      readFileSync(bundled),
      canonical,
      `harnesses/${id}/${SHARED_SKILL_RELATIVE_PATH} drifted from ${canonicalRel}; run \`node scripts/sync-shared.mjs\``,
    );
  }

  // Devin Cloud has no local hooks or stdio wait tool and keeps its own skill.
  const cloudSkill = readFileSync(resolve(ROOT, "harnesses", "devin-cloud", SHARED_SKILL_RELATIVE_PATH));
  assert.notDeepEqual(
    cloudSkill,
    canonical,
    "devin-cloud must keep its cloud-specific skill instead of the local workflow skill",
  );
});

test("the Python In-Process Integrations are discovered and never receive JS shared copies", async () => {
  assert.deepEqual(await pythonInProcessIntegrations(), ALL_PYTHON_IN_PROCESS_INTEGRATIONS);
  assert.deepEqual(await inProcessIntegrations(), ALL_IN_PROCESS_INTEGRATIONS);
  assert.deepEqual(await jsInProcessIntegrations(), ALL_JS_IN_PROCESS_INTEGRATIONS);
  assert.ok(
    !existsSync(resolve(ROOT, "harnesses", "hermes", "src")),
    "sync:shared must leave the Python In-Process Integration untouched",
  );
});

test("Hermes ships a complete zero-dependency Python In-Process Integration", async () => {
  const source = "harnesses/hermes";
  const { version } = readJson("package.json");

  for (const file of [
    "plugin.yaml",
    "pyproject.toml",
    "__init__.py",
    "credentials.py",
    "hooks.py",
    "wait_tool.py",
    "setup_cli.py",
    "version.py",
    SHARED_SKILL_RELATIVE_PATH,
    "README.md",
    "tests/test_hermes.py",
  ]) {
    assert.ok(existsSync(resolve(ROOT, source, file)), `${source}/${file} is missing`);
  }

  const manifest = readText(`${source}/plugin.yaml`);
  assert.match(manifest, /^name: orrery$/m);
  assert.match(manifest, new RegExp(`^version: ${version.replaceAll(".", "\\.")}$`, "m"),
    "the Hermes Integration version must match the repository version");
  assert.match(manifest, /^license: MIT$/m);
  assert.match(manifest, /^provides_tools:\n  - orrery_wait_for_input$/m);
  const hooksSection = manifest.slice(manifest.indexOf("provides_hooks:"));
  const declaredHooks = [...hooksSection.matchAll(/^  - ([a-z_]+)$/gm)].map((match) => match[1]);
  assert.deepEqual(declaredHooks, [
    "on_session_open",
    "on_session_start",
    "pre_llm_call",
    "post_tool_call",
    "on_session_end",
    "on_session_finalize",
    "agent_loop_stopped",
    "subagent_start",
    "subagent_stop",
  ]);
  assert.ok(!manifest.includes("pre_tool_call"),
    "Hermes fails pre_tool_call closed; the Integration must never register it");
  assert.ok(!/^requires_env:/m.test(manifest),
    "a hard requires_env gate would block the config.json Credential Source");

  const pyproject = readText(`${source}/pyproject.toml`);
  assert.match(pyproject, /^name = "orrery-hermes"$/m);
  assert.match(pyproject, new RegExp(`^version = "${version.replaceAll(".", "\\.")}"$`, "m"));
  assert.match(pyproject, /^requires-python = ">=3\.10"$/m);
  assert.match(pyproject, /^dependencies = \[\]$/m,
    "the Python Integration must stay standard-library only");
  assert.match(pyproject, /^\[project\.entry-points\."hermes_agent\.plugins"\]$/m);
  assert.match(pyproject, /^orrery = "orrery_hermes:register"$/m);
  assert.match(pyproject, /^\[tool\.setuptools\.package-data\]$/m);
  assert.match(pyproject, /^orrery_hermes = \["skills\/\*\/SKILL\.md"\]$/m);

  const versionModule = readText(`${source}/version.py`);
  assert.match(versionModule, new RegExp(`^__version__ = "${version.replaceAll(".", "\\.")}"$`, "m"));
  for (const file of ["__init__.py", "setup_cli.py"]) {
    assert.ok(!readText(`${source}/${file}`).includes(version),
      `${source}/${file} must import version.py instead of duplicating the version`);
  }

  for (const file of [
    "__init__.py", "hooks.py", "wait_tool.py", "credentials.py", "setup_cli.py", "version.py",
  ]) {
    const text = readText(`${source}/${file}`);
    for (const match of text.matchAll(/^(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) {
      const root = match[1].split(".")[0];
      assert.ok(
        [
          "argparse", "collections", "datetime", "dataclasses", "importlib", "json", "os",
          "pathlib", "platform", "queue", "re", "sys", "threading", "time", "typing",
          "urllib", "__future__",
        ].includes(root),
        `${source}/${file} imports a non-stdlib module ${match[1]}`,
      );
    }
    assert.ok(!text.includes("../../"), `${source}/${file} must not import the monorepo`);
  }

  const hooks = readText(`${source}/hooks.py`);
  assert.match(hooks, /^HARNESS = "hermes"$/m);
  assert.match(hooks, /^HOOK_SCHEMA = "orrery\.run\.hook\.v1"$/m);
  assert.ok(!hooks.includes('"pre_tool_call"'),
    "the hook implementation must not register pre_tool_call");
  assert.match(hooks, /def pre_llm_call\([^)]*\)[^:]*:\n(?:.|\n)*?return None/,
    "pre_llm_call must always return None");
  assert.match(hooks, /reporter\.flush\(\)/,
    "on_session_finalize must flush the bounded queue");

  const waitTool = readText(`${source}/wait_tool.py`);
  assert.match(waitTool, /WAIT_TOOL_SCHEMA/);
  assert.match(waitTool, /def handle_wait_tool\(args: object, \*\*kwargs: object\) -> str/);
  assert.match(waitTool, /"renew_claim",\s*\{"issueId": ids\["issueId"\], "sessionId": ids\["sessionId"\]\}/s,
    "renewal must fence with the original work-session ID");
  assert.match(waitTool, /NoRedirectHandler/);
  assert.match(waitTool, /text\/event-stream/);
  assert.match(waitTool, /"Authorization": f"Bearer \{credentials\.key\}"/);

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /hermes plugins install forge-orbit\/orrery-integrations\/harnesses\/hermes --enable/);
  assert.match(readme, /hermes plugins validate \.\/harnesses\/hermes/);
  assert.match(readme, /hermes plugins doctor \.\/harnesses\/hermes/);
  assert.match(readme, /~\/\.hermes\/plugins\//);
  assert.match(readme, /hermes orrery setup/);
  assert.match(readme, /mcp_servers\.orrery/);
  assert.match(readme, /ADR 0001/);
  assert.match(readme, /~\/\.hermes\/\.env/);
  assert.match(readme, /config\.json/);
  assert.match(readme, /bounded queue/);
  assert.match(readme, /never registers `pre_tool_call`/);
});

test("the Pi In-Process Integration ships a valid zero-dependency Pi package", async () => {
  const source = "harnesses/pi";
  const { version } = readJson("package.json");
  const manifest = readJson(`${source}/package.json`);

  assert.equal(manifest.name, "@forge-orbit/pi-orrery");
  assert.equal(manifest.version, version, "the Pi package version must match the repository version");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.license, "MIT");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim() !== "", "the Pi package needs a description");
  assert.equal(manifest.repository?.url, "git+https://github.com/forge-orbit/orrery-integrations.git");
  assert.equal(manifest.repository?.directory, "harnesses/pi");
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.deepEqual(manifest.engines, { node: ">=22" });
  assert.ok(manifest.keywords?.includes("pi-package"), "pi.dev/packages discovery needs the pi-package keyword");
  assert.deepEqual(manifest.pi, { extensions: ["./src/index.mjs"], skills: ["./skills"] });
  assert.deepEqual(manifest.exports, {
    ".": { types: "./src/index.d.ts", import: "./src/index.mjs" },
  });
  assert.deepEqual(manifest.files, ["src", "!src/**/*.test.mjs", "skills", "README.md"]);
  assert.deepEqual(manifest.peerDependencies, {
    "@earendil-works/pi-coding-agent": "*",
    typebox: "*",
  });
  assert.equal(Object.hasOwn(manifest, "dependencies"), false,
    "the host supplies every runtime dependency");
  assert.equal(Object.hasOwn(manifest, "devDependencies"), false,
    "the package must run with no install or build step");

  for (const file of [
    "src/index.mjs",
    "src/index.d.ts",
    SHARED_SKILL_RELATIVE_PATH,
    "README.md",
    ...IN_PROCESS_SHARED_MODULES.map((name) => `src/shared/${name}`),
  ]) {
    assert.ok(existsSync(resolve(ROOT, source, file)), `harnesses/pi/${file} is missing`);
  }

  for (const file of ["src/index.mjs", "src/index.d.ts"]) {
    const text = readText(`${source}/${file}`);
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
      assert.ok(
        !match[1].startsWith("../") && !match[1].startsWith("..\\"),
        `${source}/${file} must not reach outside the package: ${match[1]}`,
      );
    }
  }

  const declarations = readText(`${source}/src/index.d.ts`);
  for (const name of ["createOrreryExtension", "formatModel", "buildPiReport", "HARNESS"]) {
    assert.ok(declarations.includes(name), `index.d.ts must declare ${name}`);
  }
  assert.match(declarations, /export default function orreryExtension/);

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /pi install npm:@forge-orbit\/pi-orrery/);
  assert.match(readme, /pi install \.\/harnesses\/pi/);
  assert.match(readme, /global install \(without `-l`\)/,
    "the README must recommend a global install because project installs need Project Trust");
  assert.match(readme, /Project Trust/);
  assert.match(readme, /ORRERY_URL/);
  assert.match(readme, /ORRERY_API_KEY/);
  assert.match(readme, /config\.json/, "the README must document the config.json Credential Source");
  assert.match(readme, /--no-mcp/, "the README must document the disabled-MCP fallback");
  assert.match(readme, /~\/\.pi\/agent\/mcp\.json/, "the README must name Pi's mcp.json fallback");
  assert.match(readme, /Non-blocking guarantee/);
  assert.match(readme, /Prompts, messages, transcripts, tool arguments, and tool outputs are never/);
});

test("OpenCode ships a standalone zero-dependency V2 plugin package", async () => {
  const source = "harnesses/opencode";
  const { version } = readJson("package.json");
  const manifest = readJson(`${source}/package.json`);

  assert.equal(manifest.name, "@forge-orbit/opencode-orrery");
  assert.equal(manifest.version, version, "the package version must match the repository version");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.license, "MIT");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim().length > 0);
  assert.equal(manifest.repository?.url, "git+https://github.com/forge-orbit/orrery-integrations.git");
  assert.equal(manifest.repository?.directory, "harnesses/opencode");
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.deepEqual(manifest.keywords, ["opencode", "opencode-plugin", "orrery", "mcp"]);
  assert.deepEqual(manifest.exports, {
    ".": { types: "./src/index.d.ts", import: "./src/index.mjs" },
  });
  assert.deepEqual(manifest.files, ["src", "!src/**/*.test.mjs", "skills", "README.md"]);
  assert.deepEqual(manifest.peerDependencies, { "@opencode/plugin": "*" });
  assert.equal(Object.hasOwn(manifest, "dependencies"), false,
    "an In-Process Integration must not install runtime dependencies");
  assert.equal(Object.hasOwn(manifest, "devDependencies"), false,
    "the package must run without a build step or installed tooling");

  for (const file of [
    "src/index.mjs",
    "src/index.d.ts",
    "src/index.test.mjs",
    SHARED_SKILL_RELATIVE_PATH,
    "README.md",
    ...IN_PROCESS_SHARED_MODULES.map((name) => `src/shared/${name}`),
  ]) {
    assert.ok(existsSync(resolve(ROOT, source, file)), `expected ${source}/${file} to exist`);
  }

  const runtime = readText(`${source}/src/index.mjs`);
  assert.match(runtime, /from "\.\/shared\/credentials\.mjs"/);
  assert.match(runtime, /from "\.\/shared\/inbox-wait\.mjs"/);
  assert.match(runtime, /from "\.\/shared\/hook-runtime\.mjs"/);
  assert.match(runtime, /import\("@opencode\/plugin"\)/,
    "the runtime must resolve the host SDK dynamically");
  assert.ok(!runtime.includes("../../"), "the runtime must not import the monorepo shared core");
  for (const match of runtime.matchAll(/from\s+"([^"]+)"/g)) {
    assert.ok(match[1].startsWith("./") || match[1].startsWith("node:"),
      `unexpected runtime import ${match[1]}`);
  }

  const declarations = readText(`${source}/src/index.d.ts`);
  assert.match(declarations, /export default plugin;/);
  assert.ok(!declarations.includes("../../"), "declarations must not reference the monorepo");
  assert.ok(!/\bfrom\s+"\.\.\//.test(declarations), "declarations must not escape the package");

  const readme = readText(`${source}/README.md`);
  assert.match(readme, /opencode plugin add @forge-orbit\/opencode-orrery/);
  assert.match(readme, /\{env:\.\.\.\}/);
  assert.match(readme, /\{file:\.\.\.\}/);
  assert.match(readme, /ADR 0001/);
  assert.match(readme, /never mix/i);
  assert.match(readme, /multi-location/i);
  assert.match(readme, /oauth: false/);
  assert.match(readme, /codemode: false/);
  assert.match(readme, /tool inputs/i);
  assert.match(readme, /prompts/i);
});

test("the shared runtime stays zero-dependency and free of duplicated plumbing", async () => {
  for (const id of await bridgeIntegrations()) {
    const hook = readText(`harnesses/${id}/scripts/report-hook.mjs`);
    assert.match(hook, /from "\.\/hook-runtime\.mjs"/, `${id} report-hook must use the shared hook runtime`);
    assert.ok(!/\bfetch\(/.test(hook), `${id} report-hook must not own transport`);
    assert.ok(!/node:fs/.test(hook), `${id} report-hook must not own stdin reading or key files`);

    const transport = readText(`harnesses/${id}/scripts/mcp-stdio.mjs`);
    assert.match(transport, /from "\.\/credentials\.mjs"/, `${id} mcp-stdio must use the shared credentials`);
    assert.match(transport, /from "\.\/inbox-wait\.mjs"/, `${id} mcp-stdio must use the shared inbox wait`);
    assert.ok(!/ORRERY_API_KEY/.test(transport), `${id} mcp-stdio must not read credentials itself`);
  }

  const runtime = readText("shared/hook-runtime.mjs");
  assert.match(runtime, /from "\.\/credentials\.mjs"/);
  assert.match(runtime, /redirect: "error"/);
  assert.match(runtime, /export async function deliverReport\(/);

  const inboxWait = readText("shared/inbox-wait.mjs");
  assert.match(inboxWait, /redirect: "error"/);
  assert.match(
    inboxWait,
    /!Number\.isFinite\(leaseExpiresAt\) \|\| leaseExpiresAt - nowImpl\(\) < renewThresholdMs/,
    "the shared inbox wait must keep the lease-expiry fence",
  );
  assert.match(inboxWait, /callTool\("renew_claim", \{ issueId, sessionId \}, signal\)/,
    "renewal must send the original work-session ID");
  assert.match(inboxWait, /export function createMcpClient\(/);
  assert.match(inboxWait, /export async function waitForInput\(/);

  const transport = readText("shared/mcp-stdio.mjs");
  assert.match(transport, /from "\.\/inbox-wait\.mjs"/);
  assert.match(transport, /from "\.\/credentials\.mjs"/);
  assert.ok(!/function waitForInput/.test(transport),
    "shared/mcp-stdio.mjs must import waitForInput instead of duplicating it");
  assert.ok(!/function createMcpClient/.test(transport),
    "shared/mcp-stdio.mjs must import createMcpClient instead of duplicating it");

  for (const name of [...SHARED_MODULES, ...IN_PROCESS_SHARED_MODULES]) {
    const source = readText(`shared/${name}`);
    assert.ok(!/from "(?!node:|.\/)/.test(source), `shared/${name} must not import an external package`);
  }
  assert.deepEqual(Object.keys(readJson("package.json")).includes("dependencies"), false);
  assert.deepEqual(Object.keys(readJson("package.json")).includes("devDependencies"), false);
});

test("the installer CLI is publishable, isolates @clack/prompts, and reuses the shared core", async () => {
  const rootManifest = readJson("package.json");
  const manifest = readJson("packages/installer/package.json");

  assert.equal(rootManifest.name, "@forge-orbit/orrery-integrations-monorepo");
  assert.equal(rootManifest.private, true);
  assert.equal(manifest.name, "@forge-orbit/orrery-integrations");
  assert.equal(manifest.version, rootManifest.version, "the installer version must match the repository");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.license, "MIT");
  assert.equal(typeof manifest.description, "string");
  assert.equal(manifest.repository.url, "git+https://github.com/forge-orbit/orrery-integrations.git");
  assert.equal(manifest.repository.directory, "packages/installer");
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.deepEqual(manifest.engines, { node: ">=22" });
  assert.deepEqual(manifest.bin, {
    "orrery-integrations": "bin/orrery-integrations.mjs",
    "orrery-install": "bin/orrery-integrations.mjs",
  });
  assert.deepEqual(manifest.dependencies, { "@clack/prompts": "^1.9.0" });
  assert.ok(manifest.files.includes("bin"));
  assert.ok(manifest.files.includes("src"));
  assert.ok(manifest.files.includes("bundles"));
  assert.ok(manifest.files.includes("!src/**/*.test.mjs"));
  assert.equal(manifest.files.includes("src/**/*.test.mjs"), false);
  assert.equal(manifest.scripts?.prepack, "npm run stage:bundles");
  assert.equal(manifest.scripts?.["stage:bundles"],
    "node ../../scripts/package-release.mjs --out ./bundles --bundles-only");

  const binPath = "packages/installer/bin/orrery-integrations.mjs";
  assert.ok(existsSync(resolve(ROOT, binPath)), `${binPath} must exist`);
  assert.ok((statSync(resolve(ROOT, binPath)).mode & 0o111) !== 0, `${binPath} must be executable`);
  assert.match(readText(binPath), /^#!\/usr\/bin\/env node/);

  // The zero-install rule: only the installer package may declare a runtime
  // dependency, and the root plus every Harness package stays dependency-free.
  assert.equal(Object.hasOwn(rootManifest, "dependencies"), false);
  assert.equal(Object.hasOwn(rootManifest, "devDependencies"), false);
  for (const id of [...ALL_BRIDGE_INTEGRATIONS, ...ALL_IN_PROCESS_INTEGRATIONS]) {
    if (!existsSync(resolve(ROOT, "harnesses", id, "package.json"))) continue;
    const packageManifest = readJson(`harnesses/${id}/package.json`);
    assert.equal(Object.hasOwn(packageManifest, "dependencies"), false,
      `harnesses/${id} must stay zero-dependency`);
    assert.equal(Object.hasOwn(packageManifest, "devDependencies"), false,
      `harnesses/${id} must not require an install or build step`);
  }

  assert.equal(await installerPackageExists(), true);
  for (const name of INSTALLER_SHARED_MODULES) {
    assert.deepEqual(
      readFileSync(resolve(ROOT, "packages", "installer", "src", "shared", name)),
      readFileSync(resolve(ROOT, "shared", name)),
      `packages/installer/src/shared/${name} drifted; run \`node scripts/sync-shared.mjs\``,
    );
  }
  assert.deepEqual(
    readFileSync(resolve(ROOT, "packages", "installer", "src", "shared", SHARED_SKILL_RELATIVE_PATH)),
    readFileSync(resolve(ROOT, "shared", SHARED_SKILL_RELATIVE_PATH)),
    `packages/installer/src/shared/${SHARED_SKILL_RELATIVE_PATH} drifted; run \`node scripts/sync-shared.mjs\``,
  );

  for (const name of readdirSync(resolve(ROOT, "packages", "installer", "src"))) {
    if (!name.endsWith(".mjs") || name.endsWith(".test.mjs")) continue;
    const text = readText(`packages/installer/src/${name}`);
    assert.ok(!/from\s+["']@clack\/prompts["']/.test(text),
      `${name} must load @clack/prompts lazily, never statically`);
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith("node:")
          || specifier.startsWith("./")
          || specifier === "@clack/prompts",
        `${name} imports an unexpected module: ${specifier}`,
      );
    }
  }
  assert.match(readText("packages/installer/src/tui.mjs"), /await import\("@clack\/prompts"\)/,
    "the TUI must lazy-load @clack/prompts for a real TTY");
});

test("the installed-package verification names every shipped Integration", () => {
  const coverage = readText(".agents/skills/verify-orrery-integrations/features/README.md");
  const smoke = readText("scripts/smoke-installed.mjs");
  for (const id of [...ALL_BRIDGE_INTEGRATIONS, "devin-cloud"]) {
    assert.match(coverage, new RegExp(`\`${id}\``), `${id} must appear in the installed-package coverage matrix`);
    assert.ok(smoke.includes(`"${id}"`), `${id} must be exercised by scripts/smoke-installed.mjs`);
  }
});

test("the test script covers every test file in the repository", () => {
  const { scripts } = readJson("package.json");
  assert.ok(scripts.test.includes("'harnesses/*/scripts/*.test.mjs'"));
  assert.ok(scripts.test.includes("'harnesses/*/src/**/*.test.mjs'"));
  assert.ok(scripts.test.includes("'packages/*/src/**/*.test.mjs'"),
    "the installer package tests must run under the zero-install root suite");
  assert.ok(!scripts.test.includes("harnesses/*/src/*.test.mjs'"),
    "the recursive src glob already covers top-level src tests");
  assert.ok(scripts.test.includes("'scripts/*.test.mjs'"));
  assert.ok(scripts.test.includes("'shared/*.test.mjs'"));
  assert.equal(scripts["sync:shared"], "node scripts/sync-shared.mjs");
});
