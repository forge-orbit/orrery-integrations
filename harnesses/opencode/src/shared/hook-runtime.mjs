// Canonical lifecycle hook runtime for every Orrery Bridge Integration.
//
// A harness invokes its `scripts/report-hook.mjs` with one JSON object on stdin.
// This module reads that object with a bounded read, hands it to the harness's
// pure event mapper, and POSTs the resulting `orrery.run.hook.v1` report to
// Orrery. Everything here is best-effort: a hook must never block a tool call,
// never print stray stdout, never leak a credential, and always exit 0.
//
// Zero dependencies on Node 22+. Synced verbatim into every Bridge
// Integration's `scripts/` directory by `node scripts/sync-shared.mjs`.
import { appendFile } from "node:fs/promises";
import {
  CredentialError,
  flagEnabled,
  parseBaseUrl,
  readEnvKey,
  resolveCredentials,
  trimmed,
  withPath,
} from "./credentials.mjs";

export { trimmed };

export const HOOK_SCHEMA = "orrery.run.hook.v1";
export const HOOK_PATH = "/api/runs/hook";
export const MAX_STDIN_BYTES = 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 2000;

/**
 * Deterministic stdout contracts, selected by an explicit CLI flag so a
 * fail-closed harness (Cursor, Antigravity) receives its allow JSON even when
 * stdin is empty, truncated, malformed, or the hook is unconfigured.
 */
export const STDOUT_MODES = Object.freeze({
  none: "",
  "empty-json": "{}",
  "permission-allow": '{"permission":"allow"}',
  "decision-allow": '{"decision":"allow"}',
});

/** Parse `--stdout=<mode>` from argv. Unknown modes fall back to `none`. */
export function parseStdoutMode(argv = []) {
  for (const arg of argv) {
    const match = /^--stdout=(.+)$/.exec(String(arg));
    if (match === null) continue;
    const mode = match[1].trim();
    return Object.hasOwn(STDOUT_MODES, mode) ? mode : "none";
  }
  return "none";
}

export function formatStdout(mode) {
  const text = STDOUT_MODES[mode] ?? "";
  return text === "" ? "" : `${text}\n`;
}

export function writeStdout(mode, write = (text) => process.stdout.write(text)) {
  const text = formatStdout(mode);
  if (text !== "") write(text);
}

/** Remove credential-shaped substrings from anything written to a diagnostic sink. */
export function redact(text) {
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/orr_ak_[A-Za-z0-9_-]+/g, "orr_ak_<redacted>")
    .replace(/\b(?:sk|ghp|github_pat|xoxb)-[A-Za-z0-9_-]{8,}/g, "<redacted>")
    .replace(/(Authorization\s*[:=]\s*)"[^"]*"/gi, '$1"<redacted>"');
}

/**
 * Read stdin as UTF-8, capped strictly at `limit` bytes so a runaway harness
 * payload cannot exhaust memory. The cap is enforced on the byte total, so an
 * oversized chunk is truncated to the bytes that still fit.
 */
export function readStdin(limit = MAX_STDIN_BYTES) {
  return new Promise((done) => {
    if (process.stdin.isTTY) {
      done("");
      return;
    }
    let data = "";
    let bytes = 0;
    const finish = () => done(data);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (bytes >= limit) return;
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (bytes + chunkBytes <= limit) {
        data += chunk;
        bytes += chunkBytes;
        return;
      }
      data += Buffer.from(chunk, "utf8").subarray(0, limit - bytes).toString("utf8");
      bytes = limit;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

/** Accept a raw string, an already-parsed object, or nothing. Malformed input is null. */
export function parseHookInput(raw) {
  if (raw !== null && typeof raw === "object") return Array.isArray(raw) ? null : raw;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The `/api/runs/hook` endpoint for a base URL, preserving reverse-proxy subpaths. */
export function hookEndpoint(base) {
  const url = base instanceof URL ? new URL(base.href) : parseBaseUrl(base);
  return url === null ? null : withPath(url, HOOK_PATH);
}

/** The env-only key, or null. Never falls back to the config file. */
export function readKey(env = process.env, platform = process.platform) {
  return readEnvKey(env, platform);
}

function timeoutMs(env, fallback) {
  const configured = Number(env.ORRERY_HOOK_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

function mergeSignals(signal, timeoutMs) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? AbortSignal.timeout(timeoutMs)
    : null;
  if (signal && timeout) return AbortSignal.any([signal, timeout]);
  return signal ?? timeout ?? undefined;
}

/**
 * POST one report and drain the response. Redirects are refused so a key is
 * never replayed to another origin. Resolves true only on a 2xx and throws on
 * transport failure so each caller decides how to report it.
 */
async function sendReport(url, key, report, { fetchImpl, timeout, signal }) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(report),
    redirect: "error",
    signal: mergeSignals(signal, timeout),
  });
  await response.text?.();
  return response.ok === true;
}

/**
 * POST one report with an in-process caller's credentials and cancellation.
 *
 * Supports an explicit `credentials` object or `resolveCredentialsImpl`, an
 * optional `AbortSignal`, a bounded timeout, and a custom `fetchImpl`. Redirects
 * are refused so a key is never replayed to another origin. Returns true only
 * on a 2xx and never throws, so an In-Process Integration can treat delivery as
 * best-effort exactly like a lifecycle hook.
 *
 * @param {object} report
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @param {() => Promise<{ url: string | URL, key: string }>} [options.resolveCredentialsImpl]
 * @param {{ url: string | URL, key: string }} [options.credentials]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {Promise<boolean>}
 */
export async function deliverReport(report, options = {}) {
  try {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const resolve = options.resolveCredentialsImpl ?? resolveCredentials;
    const resolved = options.credentials ?? await resolve({ env, platform });
    const rawUrl = resolved?.url instanceof URL ? resolved.url.href : resolved?.url;
    const url = parseBaseUrl(rawUrl);
    const key = trimmed(resolved?.key);
    if (url === null || key === null) return false;
    const requestedTimeout = options.timeoutMs;
    // Never issue an unbounded fetch: invalid, zero, and negative timeouts fall
    // back to the environment setting or the hook default.
    const timeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : timeoutMs(env, DEFAULT_TIMEOUT_MS);
    return await sendReport(withPath(url, HOOK_PATH), key, report, {
      fetchImpl: options.fetchImpl ?? fetch,
      timeout,
      signal: options.signal,
    });
  } catch {
    return false;
  }
}

/**
 * POST one already-built report with explicit credentials. Returns true only on
 * a 2xx. Every failure is swallowed.
 */
export async function postReport(report, options = {}) {
  const env = options.env ?? process.env;
  const url = hookEndpoint(options.baseUrl ?? env.ORRERY_URL);
  const key = options.key ?? (await readKey(env, options.platform ?? process.platform));
  if (url === null || key === null) return false;
  try {
    return await sendReport(url, key, report, {
      fetchImpl: options.fetchImpl ?? fetch,
      timeout: options.timeoutMs ?? timeoutMs(env, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    return false;
  }
}

async function trace(env, line) {
  const path = trimmed(env.ORRERY_HOOK_TRACE);
  if (path === null) return;
  try {
    await appendFile(path, `${redact(line)}\n`, "utf8");
  } catch {
    // Tracing is best-effort and non-blocking too.
  }
}

function debug(env, line) {
  if (!flagEnabled(env.ORRERY_HOOK_DEBUG)) return;
  process.stderr.write(`${redact(line)}\n`);
}

async function deliver(report, { env, platform, fetchImpl, defaultTimeoutMs }) {
  try {
    const { url, key } = await resolveCredentials({ env, platform });
    return await sendReport(withPath(url, HOOK_PATH), key, report, {
      fetchImpl,
      timeout: timeoutMs(env, defaultTimeoutMs),
    });
  } catch (error) {
    debug(env, `orrery hook: ${error instanceof CredentialError ? error.code : "delivery failed"}`);
    return false;
  }
}

/**
 * Read stdin, map it, and report it. Always resolves, always exits 0, and always
 * emits the configured stdout contract.
 *
 * @param {object} options
 * @param {(input: object|null, context: {at: string, harnessVersion: string|null}) => object|null} options.map
 */
export async function runHook(options = {}) {
  const {
    map,
    argv = process.argv.slice(2),
    env = process.env,
    platform = process.platform,
    fetchImpl = fetch,
    readStdinImpl = readStdin,
    harnessVersion = null,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const mode = parseStdoutMode(argv);
  try {
    const input = parseHookInput(await readStdinImpl());
    const report = map(input, { at: new Date().toISOString(), harnessVersion });
    if (report !== null) {
      const accepted = await deliver(report, { env, platform, fetchImpl, defaultTimeoutMs });
      await trace(
        env,
        JSON.stringify({
          event: report.event,
          nativeSessionId: report.runKey?.nativeSessionId ?? null,
          model: report.model ?? null,
          harnessVersion: report.harnessVersion ?? null,
          agentId: report.agentId ?? null,
          agentType: report.agentType ?? null,
          accepted,
          at: report.at,
        }),
      );
      debug(env, `orrery hook ${report.event}: ${accepted ? "accepted" : "not accepted"}`);
    }
  } catch (error) {
    debug(env, `orrery hook: ${error?.message ?? "failed"}`);
  } finally {
    writeStdout(mode);
  }
}
