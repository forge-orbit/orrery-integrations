// Orrery In-Process Integration for OpenCode V2 (`@opencode/plugin`).
//
// The plugin runs inside the OpenCode server and reports lifecycle transitions
// from `ctx.event.subscribe()` to Orrery, registers Orrery's Streamable HTTP
// `/mcp` endpoint through `ctx.mcp.transform()`, and exposes the native
// `orrery_wait_for_input` tool through `ctx.tool.transform()`.
//
// Zero runtime dependencies on Node 22+. The OpenCode SDK is a host-provided
// `peerDependencies` entry: the default export uses `Plugin.define()` when the
// host package is resolvable and otherwise falls back to the plain
// `{ id, setup }` definition so the source stays directly importable.
//
// Privacy: lifecycle reports read an allowlist only (`sessionID`, `parentID`,
// `agent`, `model`, `ctx.app.version`). Prompts, messages, transcripts, tool
// inputs, and tool outputs are never read, logged, or transmitted. The API key
// stays in the Authorization header and is never part of a hook body or a
// diagnostic line.
import { readFile as readFilePromise } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CredentialError,
  expandTilde,
  flagEnabled,
  parseBaseUrl,
  resolveCredentials,
  trimmed,
  usesEnvCredentialSource,
  withPath,
} from "./shared/credentials.mjs";
import {
  HOOK_SCHEMA,
  deliverReport,
  redact,
} from "./shared/hook-runtime.mjs";
import {
  OrreryMcpError,
  WAIT_TOOL_SCHEMA,
  createMcpClient,
  waitForInput,
} from "./shared/inbox-wait.mjs";

export const HARNESS = "opencode";
export const SCHEMA = HOOK_SCHEMA;
export const MCP_SERVER_NAME = "orrery";
export const MCP_PROTOCOL_DEFAULT = "legacy";
export const MCP_PROTOCOLS = Object.freeze(["legacy", "auto", "2026-07-28"]);
export const SKILL_NAME = "orrery-workflow";
export const SKILL_PATH = fileURLToPath(
  new URL("../skills/orrery-workflow/SKILL.md", import.meta.url),
);

/** Event types that produce a report; every other event is metadata or ignored. */
const REPORT_EVENT_TYPES = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.tool.called",
]);

/** Terminal execution events, mapped to `run_ended` or `child_ended`. */
const TERMINAL_EVENT_TYPES = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

const EMPTY_METADATA = Object.freeze({
  parentID: null,
  agent: null,
  model: null,
  location: null,
  hydrated: false,
});

function asObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function mergeMetadata(existing, incoming, hydrated) {
  const previous = existing ?? EMPTY_METADATA;
  const incomingLocation = incoming?.location;
  const location = locationKey(incomingLocation) !== null
    ? incomingLocation
    : previous.location ?? incomingLocation ?? null;
  return {
    parentID: trimmed(incoming?.parentID) ?? previous.parentID ?? null,
    agent: trimmed(incoming?.agent) ?? previous.agent ?? null,
    model: trimmed(incoming?.model) ?? previous.model ?? null,
    location,
    hydrated,
  };
}

/**
 * Format an OpenCode `Model.Ref` as `${providerID}/${id}`. A plain string is
 * accepted so a version-drifting host payload still degrades cleanly.
 */
export function formatModel(model) {
  const direct = trimmed(model);
  if (direct !== null) return direct;
  const providerID = trimmed(model?.providerID);
  const id = trimmed(model?.id);
  return providerID !== null && id !== null ? `${providerID}/${id}` : null;
}

/** Copy only the allowlisted metadata fields from a session payload. */
export function sessionMetadata(value) {
  const session = asObject(value);
  return {
    parentID: trimmed(session.parentID),
    agent: trimmed(session.agent),
    model: formatModel(session.model),
    location: asObject(session.location),
  };
}

function locationKey(location) {
  const directory = trimmed(location?.directory);
  if (directory === null) return null;
  return `${directory}\u0000${trimmed(location?.workspaceID) ?? ""}`;
}

/** True when two OpenCode location refs name the same workspace directory. */
export function sameLocation(left, right) {
  const leftKey = locationKey(left);
  return leftKey !== null && leftKey === locationKey(right);
}

function pathApi(platform) {
  return platform === "win32" ? win32 : posix;
}

function optionPath(value, env, platform, directory) {
  const expanded = expandTilde(value, env, platform);
  if (expanded === null) return null;
  const path = pathApi(platform);
  if (path.isAbsolute(expanded)) return expanded;
  const base = trimmed(directory);
  return base === null ? path.resolve(expanded) : path.resolve(base, expanded);
}

async function readOptionsKey(options, { env, platform, readFile, directory }) {
  const inline = trimmed(options.apiKey);
  if (inline !== null) return inline;
  const file = optionPath(options.apiKeyFile, env, platform, directory);
  if (file === null) return null;
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new CredentialError(
      "key-unreadable",
      `Could not read the Orrery key file ${file} from the OpenCode plugin options.`,
    );
  }
  const key = trimmed(text);
  if (key === null) {
    throw new CredentialError(
      "key-unreadable",
      `The Orrery key file ${file} from the OpenCode plugin options is empty.`,
    );
  }
  return key;
}

/**
 * Resolve Orrery connection details for an OpenCode plugin instance.
 *
 * This extends ADR 0001 to `ctx.options` without ever mixing origins:
 *
 * 1. If any `options.url`, `options.apiKey`, or `options.apiKeyFile` is
 *    non-empty, only the options are read. A partial or invalid set throws; it
 *    never borrows an environment value or `config.json`.
 * 2. Otherwise, an `options.configFile` is used only when no credential
 *    environment variable selects the environment Credential Source.
 * 3. Otherwise the canonical ADR 0001 environment-only or `config.json`-only
 *    Credential Source applies.
 *
 * Relative `apiKeyFile` and `configFile` paths resolve from `directory` (the
 * OpenCode project location) when it is set, otherwise from the process cwd.
 *
 * @param {{
 *   options?: Record<string, unknown>,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   directory?: string,
 *   readFile?: (path: string, encoding: "utf8") => Promise<string>,
 * }} [input]
 * @returns {Promise<{ source: "options" | "env" | "config", url: URL, key: string }>}
 */
export async function resolvePluginCredentials(input = {}) {
  const options = asObject(input.options);
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const directory = trimmed(input.directory);
  const readFile = input.readFile ?? readFilePromise;

  const optionUrl = trimmed(options.url);
  const optionKey = trimmed(options.apiKey);
  const optionKeyFile = trimmed(options.apiKeyFile);
  if (optionUrl !== null || optionKey !== null || optionKeyFile !== null) {
    const url = parseBaseUrl(optionUrl);
    if (url === null) {
      throw new CredentialError(
        "options-invalid-url",
        "The OpenCode plugin option \"url\" must be an HTTP or HTTPS base URL with no userinfo, query, or fragment.",
      );
    }
    const key = await readOptionsKey(options, { env, platform, readFile, directory });
    if (key === null) {
      throw new CredentialError(
        "options-incomplete",
        "Set the OpenCode plugin option \"apiKey\" or \"apiKeyFile\" for Orrery. "
          + "Plugin options are never combined with ORRERY_* environment variables or config.json.",
      );
    }
    return { source: "options", url, key };
  }

  const configFile = trimmed(options.configFile);
  if (configFile !== null && !usesEnvCredentialSource(env)) {
    const configPath = optionPath(configFile, env, platform, directory) ?? configFile;
    return resolveCredentials({
      env: { ...env, ORRERY_CONFIG_FILE: configPath },
      platform,
      readFile,
    });
  }
  return resolveCredentials({ env, platform, readFile });
}

/** Normalize the OpenCode MCP protocol option, defaulting to legacy MCP. */
export function mcpProtocol(value) {
  const protocol = trimmed(value);
  return protocol !== null && MCP_PROTOCOLS.includes(protocol) ? protocol : MCP_PROTOCOL_DEFAULT;
}

/**
 * Build the remote Streamable HTTP MCP registration for Orrery.
 *
 * `oauth: false` stops OpenCode from attempting OAuth discovery, `codemode:
 * false` exposes the tools directly to the model, and `protocol: "legacy"`
 * speaks MCP revisions up to 2025-11-25. The reverse-proxy subpath on the base
 * URL is preserved by appending `/mcp` to the pathname.
 *
 * @param {{ url: string | URL, key: string }} credentials
 * @param {{ protocol?: unknown }} [options]
 */
export function buildMcpServer(credentials, options = {}) {
  const url = parseBaseUrl(credentials?.url instanceof URL ? credentials.url.href : credentials?.url);
  const key = trimmed(credentials?.key);
  if (url === null || key === null) {
    throw new CredentialError("mcp-unconfigured", "Orrery MCP requires a base URL and an API key.");
  }
  return {
    type: "remote",
    url: withPath(url, "/mcp").href,
    headers: { Authorization: `Bearer ${key}` },
    oauth: false,
    codemode: false,
    protocol: mcpProtocol(options.protocol),
  };
}

/** Combine the tool-call signal with the plugin-unload signal. */
export function combineSignals(...signals) {
  const active = signals.filter(
    (signal) => signal !== null && typeof signal === "object"
      && typeof signal.aborted === "boolean" && typeof signal.addEventListener === "function",
  );
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/**
 * Build the native `orrery_wait_for_input` tool definition.
 *
 * The tool delegates to the synced `waitForInput` state machine, so the same
 * lease fence and renewal arguments protect OpenCode as every Bridge
 * Integration. `context.progress` receives the wait status, `context.signal`
 * and the plugin-unload signal both cancel in-flight work, and a 3xx response
 * is refused by the shared MCP client.
 *
 * @param {{
 *   resolveCredentialsImpl: () => Promise<{ url: string | URL, key: string }>,
 *   fetchImpl?: typeof fetch,
 *   unloadSignal?: AbortSignal,
 *   waitOptions?: Record<string, unknown>,
 * }} options
 */
export function buildWaitTool(options) {
  const {
    resolveCredentialsImpl,
    fetchImpl,
    unloadSignal,
    waitOptions = {},
  } = options ?? {};

  const execute = async (input, context = {}) => {
    try {
      const client = createMcpClient({ resolveCredentialsImpl, fetchImpl });
      const signal = combineSignals(context?.signal, unloadSignal);
      const progress = context?.progress;
      const onProgress = typeof progress === "function"
        ? (update) => {
          try {
            const pending = progress.call(context, update);
            if (pending !== null && typeof pending === "object" && typeof pending.catch === "function") {
              pending.catch(() => {});
            }
          } catch {
            // A host progress callback must never break the wait.
          }
        }
        : undefined;

      const result = await waitForInput(input ?? {}, {
        ...waitOptions,
        callTool: client.callTool,
        signal,
        onProgress,
      });
      return { content: result.content };
    } catch (error) {
      // Cancellation is not an Orrery failure and must stay an AbortError.
      if (error?.name === "AbortError") throw error;
      const message = error instanceof OrreryMcpError || error instanceof CredentialError
        ? redact(error.message)
        : "Orrery wait failed.";
      throw new OrreryMcpError(message);
    }
  };

  return {
    name: WAIT_TOOL_SCHEMA.name,
    description: WAIT_TOOL_SCHEMA.description,
    input: WAIT_TOOL_SCHEMA.inputSchema,
    options: { codemode: false },
    execute,
  };
}

/**
 * Build the exact `orrery.run.hook.v1` body for one OpenCode event.
 *
 * Root sessions report `run_started`, `run_heartbeat`, and `run_ended` with
 * their own session ID. Child sessions keep the parent run key and carry the
 * child session ID in `agentId`; `child_ended` can therefore never be anonymous.
 *
 * @param {string} type
 * @param {string} sessionID
 * @param {{ parentID?: string | null, agent?: string | null, model?: string | null }} metadata
 * @param {{ harnessVersion?: string | null, at?: string }} [options]
 */
export function buildEventReport(type, sessionID, metadata, options = {}) {
  const meta = metadata ?? EMPTY_METADATA;
  const parentID = trimmed(meta.parentID);
  const model = trimmed(meta.model);
  const agent = trimmed(meta.agent);
  const isChild = parentID !== null;
  const report = {
    schema: SCHEMA,
    event: null,
    runKey: { harness: HARNESS, nativeSessionId: isChild ? parentID : sessionID },
    model,
    harnessVersion: trimmed(options.harnessVersion),
    at: options.at ?? new Date().toISOString(),
    ...(isChild ? { agentId: sessionID, agentType: agent } : {}),
  };

  if (type === "session.execution.started") {
    return { ...report, event: isChild ? "child_started" : "run_started" };
  }
  if (TERMINAL_EVENT_TYPES.has(type)) {
    return { ...report, event: isChild ? "child_ended" : "run_ended" };
  }
  if (type === "session.step.started" || type === "session.tool.called") {
    return { ...report, event: "run_heartbeat" };
  }
  return null;
}

function deleteSessionTree(sessions, sessionID) {
  const doomed = new Set([sessionID]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, metadata] of sessions) {
      const parentID = trimmed(metadata?.parentID);
      if (parentID !== null && doomed.has(parentID) && !doomed.has(id)) {
        doomed.add(id);
        changed = true;
      }
    }
  }
  for (const id of doomed) sessions.delete(id);
}

/** Parse a bundled SKILL.md into an OpenCode `Skill.Info`-compatible object. */
export function parseSkillMarkdown(text, skillPath = SKILL_PATH) {
  const source = typeof text === "string" ? text : "";
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  const fields = {};
  if (match !== null) {
    for (const line of match[1].split(/\r?\n/)) {
      const separator = line.indexOf(":");
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      const rawValue = line.slice(separator + 1).trim();
      fields[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
  const body = (match !== null ? source.slice(match[0].length) : source).trim();
  const id = trimmed(fields.name) ?? SKILL_NAME;
  const description = trimmed(fields.description);
  return {
    id,
    name: id,
    ...(description !== null ? { description } : {}),
    autoinvoke: true,
    path: skillPath,
    content: body,
  };
}

/** Read and parse the bundled `orrery-workflow` skill from disk. */
export async function loadBundledSkill({
  readFile = readFilePromise,
  skillPath = SKILL_PATH,
} = {}) {
  const raw = await readFile(skillPath, "utf8");
  return parseSkillMarkdown(raw, skillPath);
}

/**
 * Create the Orrery plugin definition.
 *
 * The definition is host-agnostic: `setup(ctx)` returns a cleanup function that
 * aborts the background event subscription, in-flight event deliveries, and any
 * running native tool call. It never blocks on the event stream.
 *
 * Tests can inject `env`, `platform`, `readFile`, `fetchImpl`, `now`,
 * `waitOptions`, and `debugSink`; none of these are required by OpenCode.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   readFile?: (path: string, encoding: "utf8") => Promise<string>,
 *   fetchImpl?: typeof fetch,
 *   now?: () => Date | string | number,
 *   waitOptions?: Record<string, unknown>,
 *   debugSink?: (line: string) => void,
 * }} [overrides]
 */
export function createOrreryPlugin(overrides = {}) {
  const env = overrides.env ?? process.env;
  const platform = overrides.platform ?? process.platform;
  const readFile = overrides.readFile ?? readFilePromise;
  const skillPath = overrides.skillPath ?? SKILL_PATH;
  const fetchImpl = overrides.fetchImpl ?? fetch;
  const waitOptions = overrides.waitOptions ?? {};
  const now = overrides.now ?? (() => new Date());
  const debugSink = overrides.debugSink ?? ((line) => process.stderr.write(`${line}\n`));

  return {
    id: "orrery",
    async setup(ctx) {
      const context = asObject(ctx);
      const options = asObject(context.options);
      const unload = new AbortController();
      const harnessVersion = trimmed(context?.app?.version);
      const ctxLocation = locationKey(context.location);
      const directory = trimmed(context?.location?.directory);
      const sessions = new Map();
      const hydrating = new Map();

      const at = () => {
        const value = now();
        const date = value instanceof Date ? value : new Date(value);
        return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
      };

      const debug = (line) => {
        if (!flagEnabled(env.ORRERY_HOOK_DEBUG)) return;
        try {
          debugSink(redact(line));
        } catch {
          // Diagnostics are opt-in and must never break the plugin.
        }
      };

      const resolveCredentialsImpl = () => resolvePluginCredentials({
        options,
        env,
        platform,
        directory,
        readFile,
      });

      const hydrateSession = async (sessionID) => {
        const existing = sessions.get(sessionID);
        if (existing?.hydrated === true) return existing;
        if (hydrating.has(sessionID)) return hydrating.get(sessionID);
        const get = context?.session?.get;
        if (typeof get !== "function") return existing ?? null;
        const pending = (async () => {
          try {
            const info = await get.call(context.session, { sessionID });
            if (info === null || typeof info !== "object") return existing ?? null;
            const metadata = mergeMetadata(existing, sessionMetadata(info), true);
            sessions.set(sessionID, metadata);
            return metadata;
          } catch {
            // A missing session is a clean cache miss, never a plugin failure.
            return existing ?? null;
          } finally {
            hydrating.delete(sessionID);
          }
        })();
        hydrating.set(sessionID, pending);
        return pending;
      };

      const matchesThisLocation = (location) => {
        if (ctxLocation === null) return true;
        const key = locationKey(location);
        return key !== null && key === ctxLocation;
      };

      const emit = async (report) => {
        if (report === null || unload.signal.aborted) return;
        try {
          await deliverReport(report, {
            env,
            platform,
            resolveCredentialsImpl,
            fetchImpl,
            signal: unload.signal,
          });
        } catch {
          // Lifecycle reporting is best-effort, exactly like a command hook.
        }
      };

      const processEvent = async (event) => {
        if (event === null || typeof event !== "object" || Array.isArray(event)) return;
        const type = trimmed(event.type);
        const sessionID = trimmed(event.sessionID);
        if (type === null || sessionID === null) return;

        if (type === "session.created") {
          sessions.set(sessionID, mergeMetadata(sessions.get(sessionID), sessionMetadata(event), true));
          return;
        }
        if (type === "session.deleted") {
          deleteSessionTree(sessions, sessionID);
          return;
        }
        if (type === "session.agent.selected" || type === "session.model.selected") {
          const next = { ...(sessions.get(sessionID) ?? EMPTY_METADATA) };
          if (type === "session.agent.selected") {
            const agent = trimmed(event.agent);
            if (agent !== null) next.agent = agent;
          } else {
            const model = formatModel(event.model);
            if (model !== null) next.model = model;
          }
          sessions.set(sessionID, next);
          return;
        }
        if (!REPORT_EVENT_TYPES.has(type)) return;

        let metadata = sessions.get(sessionID);
        if (metadata === undefined || metadata.hydrated !== true) {
          // A selection event may create a partial entry before session.created;
          // never let that entry suppress the authoritative hydration.
          metadata = await hydrateSession(sessionID) ?? metadata;
        }
        const location = locationKey(event.location) !== null ? event.location : metadata?.location;
        if (!matchesThisLocation(location)) return;

        let effective = metadata ?? EMPTY_METADATA;
        if (type === "session.step.started") {
          const agent = trimmed(event.agent);
          const model = formatModel(event.model);
          if (agent !== null || model !== null) {
            effective = { ...effective };
            if (agent !== null) effective.agent = agent;
            if (model !== null) effective.model = model;
            sessions.set(sessionID, effective);
          }
        }

        const report = buildEventReport(type, sessionID, effective, {
          harnessVersion,
          at: at(),
        });
        await emit(report);

        // Keep the root cache for later turns, and keep a parent cached when a
        // child finishes first. Only the terminal child's own entry is dropped.
        if (TERMINAL_EVENT_TYPES.has(type) && trimmed(effective.parentID) !== null) {
          sessions.delete(sessionID);
        }
      };

      const consume = async () => {
        let stream;
        try {
          stream = context?.event?.subscribe?.({ signal: unload.signal });
        } catch (error) {
          debug(`orrery event subscription failed: ${error?.message ?? "unknown error"}`);
          return;
        }
        if (stream === null || stream === undefined
          || (typeof stream[Symbol.asyncIterator] !== "function"
            && typeof stream[Symbol.iterator] !== "function")) {
          return;
        }
        try {
          for await (const event of stream) {
            if (unload.signal.aborted) break;
            try {
              await processEvent(event);
            } catch (error) {
              debug(`orrery event handling failed: ${error?.message ?? "unknown error"}`);
            }
          }
        } catch (error) {
          if (!unload.signal.aborted) {
            debug(`orrery event stream failed: ${error?.message ?? "unknown error"}`);
          }
        }
      };

      const registerMcp = async () => {
        if (typeof context?.mcp?.transform !== "function") return;
        let server;
        try {
          server = buildMcpServer(await resolveCredentialsImpl(), options);
        } catch (error) {
          debug(`orrery MCP not registered: ${error instanceof CredentialError ? error.code : "unconfigured"}`);
          return;
        }
        try {
          await context.mcp.transform((editor) => {
            editor.set(MCP_SERVER_NAME, server);
          });
        } catch (error) {
          debug(`orrery MCP registration failed: ${error?.message ?? "unknown error"}`);
        }
      };

      const registerTool = async () => {
        if (typeof context?.tool?.transform !== "function") return;
        const tool = buildWaitTool({
          resolveCredentialsImpl,
          fetchImpl,
          unloadSignal: unload.signal,
          waitOptions,
        });
        try {
          await context.tool.transform((editor) => {
            editor.add(tool);
          });
        } catch (error) {
          debug(`orrery wait tool registration failed: ${error?.message ?? "unknown error"}`);
        }
      };

      const registerSkill = async () => {
        if (typeof context?.skill?.transform !== "function") return;
        let skill;
        try {
          skill = await loadBundledSkill({ readFile, skillPath });
        } catch (error) {
          debug(`orrery skill load failed: ${error?.message ?? "unknown error"}`);
          return;
        }
        try {
          await context.skill.transform((editor) => {
            if (typeof editor?.get === "function" && editor.get(skill.id) !== undefined) return;
            editor.add(skill);
          });
        } catch (error) {
          debug(`orrery skill registration failed: ${error?.message ?? "unknown error"}`);
        }
      };

      await registerMcp();
      await registerTool();
      await registerSkill();
      // The subscription runs in the background: setup never waits for events.
      void consume();

      return () => {
        unload.abort();
      };
    },
  };
}

function hostDefine(pluginSdk, plugin) {
  const define = pluginSdk?.Plugin?.define;
  return typeof define === "function" ? define(plugin) : plugin;
}

/**
 * Apply the host's `Plugin.define()` when it is available. An explicitly
 * injected SDK is used as-is; otherwise `@opencode/plugin` is imported
 * dynamically and a missing package falls back to the plain definition.
 */
export async function defineWithHost(plugin, pluginSdk) {
  if (pluginSdk !== undefined) return hostDefine(pluginSdk, plugin);
  try {
    return hostDefine(await import("@opencode/plugin"), plugin);
  } catch {
    return plugin;
  }
}

export default await defineWithHost(createOrreryPlugin());

export { OrreryMcpError };
