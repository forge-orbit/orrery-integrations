// Type declarations for the Orrery OpenCode V2 In-Process Integration.
//
// The runtime is ESM (`./index.mjs`) and declares `@opencode/plugin` only as a
// host-provided peer dependency, so these declarations stay standalone.

/** The OpenCode location where one plugin instance is loaded. */
export interface OrreryLocation {
  directory?: string;
  workspaceID?: string;
  project?: {
    id?: string;
    directory?: string;
    canonical?: string;
  };
}

/** An OpenCode model reference, rendered as `${providerID}/${id}`. */
export interface OrreryModelRef {
  providerID?: string;
  id?: string;
  variant?: string;
}

/** The subset of an OpenCode server event this plugin reads. */
export interface OrreryEvent {
  type?: string;
  sessionID?: string;
  location?: OrreryLocation;
  parentID?: string;
  agent?: string;
  model?: OrreryModelRef | string;
  [key: string]: unknown;
}

/** A remote Streamable HTTP MCP server registration. */
export interface OrreryRemoteMcpServer {
  type: "remote";
  url: string;
  headers: { Authorization: string };
  oauth: false;
  codemode: false;
  protocol: "legacy" | "auto" | "2026-07-28";
}

/** Input accepted by the native `orrery_wait_for_input` tool. */
export interface OrreryWaitInput {
  issueId: string;
  questionId: string;
  runId: string;
  sessionId: string;
}

/** Progress updates streamed through OpenCode's tool context. */
export interface OrreryWaitProgress {
  status: string;
  elapsedMs: number;
  remainingMs: number;
}

export interface OrreryWaitToolContext {
  signal?: AbortSignal;
  progress?: (update: OrreryWaitProgress) => unknown;
  [key: string]: unknown;
}

export interface OrreryWaitTool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options: { codemode: false };
  execute(
    input: OrreryWaitInput,
    context: OrreryWaitToolContext,
  ): Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

export interface OrrerySkillInfo {
  id: string;
  name: string;
  description?: string;
  autoinvoke: boolean;
  path: string;
  content: string;
}

/** The plugin-only methods this Integration consumes from the OpenCode context. */
export interface OrreryPluginContext {
  app?: { version?: string; [key: string]: unknown };
  location?: OrreryLocation;
  options?: Record<string, unknown>;
  event?: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<OrreryEvent>;
  };
  mcp?: {
    transform(callback: (editor: {
      set(name: string, config: OrreryRemoteMcpServer): void;
    }) => void): Promise<unknown>;
  };
  tool?: {
    transform(callback: (editor: { add(tool: OrreryWaitTool): void }) => void): Promise<unknown>;
  };
  skill?: {
    transform(callback: (editor: {
      get?(id: string): OrrerySkillInfo | undefined;
      add(skill: OrrerySkillInfo): void;
    }) => void): Promise<unknown>;
  };
  session?: {
    get(input: { sessionID: string }): Promise<unknown>;
  };
  [key: string]: unknown;
}

/** A host-agnostic OpenCode V2 plugin definition. */
export interface OrreryPluginDefinition {
  readonly id: "orrery";
  setup(context: OrreryPluginContext): Promise<void | (() => void | Promise<void>)> | void | (() => void | Promise<void>);
}

/** Resolved Orrery connection details from exactly one Credential Source. */
export interface OrreryCredentials {
  source: "options" | "env" | "config";
  url: URL;
  key: string;
  configPath?: string;
  keyFile?: string;
}

export interface ResolveOrreryCredentialsInput {
  options?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  platform?: string;
  directory?: string;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
}

export interface OrreryPluginOverrides {
  env?: Record<string, string | undefined>;
  platform?: string;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  skillPath?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date | string | number;
  waitOptions?: Record<string, unknown>;
  debugSink?: (line: string) => void;
}

export declare const HARNESS: "opencode";
export declare const SCHEMA: "orrery.run.hook.v1";
export declare const MCP_SERVER_NAME: "orrery";
export declare const MCP_PROTOCOL_DEFAULT: "legacy";
export declare const MCP_PROTOCOLS: readonly ["legacy", "auto", "2026-07-28"];
export declare const SKILL_NAME: "orrery-workflow";
export declare const SKILL_PATH: string;

/** Render an OpenCode model reference as `${providerID}/${id}`. */
export declare function formatModel(model: OrreryModelRef | string | null | undefined): string | null;

/** Read only the allowlisted lifecycle metadata from a session payload. */
export declare function sessionMetadata(value: unknown): {
  parentID: string | null;
  agent: string | null;
  model: string | null;
  location: OrreryLocation;
};

/** True when two OpenCode location refs name the same workspace directory. */
export declare function sameLocation(left: unknown, right: unknown): boolean;

/**
 * Resolve credentials from `ctx.options`, the environment, or `config.json`
 * without ever mixing sources.
 */
export declare function resolvePluginCredentials(
  input?: ResolveOrreryCredentialsInput,
): Promise<OrreryCredentials>;

/** Normalize the MCP protocol option, defaulting to `"legacy"`. */
export declare function mcpProtocol(value: unknown): "legacy" | "auto" | "2026-07-28";

/** Build Orrery's remote `/mcp` registration with OAuth and Code Mode disabled. */
export declare function buildMcpServer(
  credentials: { url: string | URL; key: string },
  options?: { protocol?: unknown },
): OrreryRemoteMcpServer;

/** Combine a tool-call signal with the plugin-unload signal. */
export declare function combineSignals(...signals: Array<AbortSignal | null | undefined>): AbortSignal | undefined;

/** Build the native `orrery_wait_for_input` tool definition. */
export declare function buildWaitTool(options: {
  resolveCredentialsImpl: () => Promise<{ url: string | URL; key: string }>;
  fetchImpl?: typeof fetch;
  unloadSignal?: AbortSignal;
  waitOptions?: Record<string, unknown>;
}): OrreryWaitTool;

/** Build the exact `orrery.run.hook.v1` body for one OpenCode event. */
export declare function buildEventReport(
  type: string,
  sessionID: string,
  metadata: { parentID?: string | null; agent?: string | null; model?: string | null },
  options?: { harnessVersion?: string | null; at?: string },
): Record<string, unknown> | null;

/** Parse a bundled SKILL.md into an OpenCode `Skill.Info`-compatible object. */
export declare function parseSkillMarkdown(text: string, skillPath?: string): OrrerySkillInfo;

/** Read and parse the bundled `orrery-workflow` skill from disk. */
export declare function loadBundledSkill(options?: {
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  skillPath?: string;
}): Promise<OrrerySkillInfo>;

/** Create the host-agnostic plugin definition. */
export declare function createOrreryPlugin(overrides?: OrreryPluginOverrides): OrreryPluginDefinition;

/** Apply `Plugin.define()` when the host SDK is available. */
export declare function defineWithHost(
  plugin: OrreryPluginDefinition,
  pluginSdk?: unknown,
): Promise<OrreryPluginDefinition>;

/** Actionable Orrery MCP failure surfaced by the native wait tool. */
export declare class OrreryMcpError extends Error {}

declare const plugin: OrreryPluginDefinition;
export default plugin;
