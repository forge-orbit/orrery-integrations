/**
 * Type declarations for `@forge-orbit/pi-orrery`.
 *
 * The package is plain zero-dependency ESM; the host supplies the real Pi
 * `ExtensionAPI` at run time. These structural types describe exactly the
 * surface this Integration uses.
 */

export const HARNESS: "pi";
export const SCHEMA: "orrery.run.hook.v1";
export const SHUTDOWN_TIMEOUT_MS: number;
export const MCP_SERVER_NAME: "orrery";
export const MCP_TIMEOUT_SECONDS: number;
export const PI_EVENTS: readonly string[];

export type PiRunEvent = "run_started" | "run_heartbeat" | "run_ended";

export interface PiModel {
  provider?: string | null;
  id?: string | null;
}

export interface PiSessionManager {
  getSessionId?(): string | null | undefined;
}

export interface PiUi {
  notify?(message: string, level?: string): void;
}

export interface PiContext {
  sessionManager?: PiSessionManager;
  model?: PiModel | null;
  hasUI?: boolean;
  ui?: PiUi;
}

export interface PiReport {
  schema: "orrery.run.hook.v1";
  event: PiRunEvent;
  runKey: {
    harness: "pi";
    nativeSessionId: string;
  };
  model: string | null;
  harnessVersion: string | null;
  at: string;
}

export interface PiReportInput {
  event?: string | null;
  nativeSessionId?: string | null;
  model?: string | null;
  harnessVersion?: string | null;
  at?: string | null;
}

export interface PiToolContent {
  type: "text";
  text: string;
}

export interface PiToolUpdate {
  content: PiToolContent[];
  details: {
    status: string;
    elapsedMs: number;
    remainingMs: number;
  };
}

export interface PiToolResult {
  content: PiToolContent[];
  details: unknown;
}

export interface PiWaitToolDefinition {
  name: "orrery_wait_for_input";
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  exposure: "direct";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: PiToolUpdate) => void,
    ctx?: PiContext,
  ): Promise<PiToolResult>;
}

export interface PiMcpServerConfig {
  url: string;
  headers: Record<string, string>;
  exposure: "direct";
  timeout: number;
}

export interface PiExtensionApi {
  on?(
    event: string,
    handler: (event: Record<string, unknown>, ctx: PiContext) => unknown,
  ): (() => void) | void;
  registerTool?(definition: PiWaitToolDefinition): void;
  registerMcpServer?(name: string, config: PiMcpServerConfig): void;
}

export interface CredentialOverride {
  env?: OrreryEnv;
  platform?: string;
}

export type OrreryEnv = Record<string, string | undefined>;

export interface ResolvedCredentials {
  url: string | URL;
  key: string;
}

export interface OrreryDeliveryOptions {
  env?: OrreryEnv;
  platform?: string;
  resolveCredentialsImpl?: (overrides?: CredentialOverride) => Promise<ResolvedCredentials>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OrreryWaitOptions {
  maxWaitMs?: number;
  pollIntervalMs?: number;
  renewThresholdMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
  perfNowImpl?: () => number;
}

export interface OrreryExtensionOptions {
  env?: OrreryEnv;
  platform?: string;
  harnessVersion?: string | null;
  resolveHarnessVersionImpl?: () => Promise<string | null | undefined>;
  hookTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  mcpTimeoutMs?: number;
  resolveCredentialsImpl?: (overrides?: CredentialOverride) => Promise<ResolvedCredentials>;
  deliverReportImpl?: (
    report: PiReport,
    options: OrreryDeliveryOptions,
  ) => Promise<boolean> | boolean;
  fetchImpl?: typeof fetch;
  waitOptions?: OrreryWaitOptions;
}

export interface OrreryExtensionState {
  activeSessionId: string | null;
  started: boolean;
  model: string | null;
  harnessVersion: string | null;
  mcp: {
    status: "pending" | "registered" | "unconfigured" | "unsupported" | "failed";
    warning: string | null;
  };
  waitTool: "pending" | "registered" | "unsupported";
}

export interface OrreryPiExtension {
  (pi: PiExtensionApi): Promise<void>;
  setup(pi: PiExtensionApi): Promise<void>;
  readonly state: OrreryExtensionState;
}

export function mapEvent(eventName: string | null | undefined): PiRunEvent | null;
export function formatModel(model: PiModel | null | undefined): string | null;
export function nativeSessionId(ctx: PiContext | null | undefined): string | null;
export function buildPiReport(input?: PiReportInput): PiReport | null;
export function createOrreryExtension(options?: OrreryExtensionOptions): OrreryPiExtension;

export default function orreryExtension(pi: PiExtensionApi): Promise<void>;
