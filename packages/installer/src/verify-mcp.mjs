// Lightweight `/mcp` connectivity check for the installer.
//
// The installer reuses the canonical Streamable HTTP caller from
// `./shared/inbox-wait.mjs` so it negotiates exactly the same protocol and
// refuses redirects exactly like every installed Integration. Diagnostics are
// actionable and redacted; a raw key is never returned or printed.
import { readFileSync } from "node:fs";
import { createMcpClient, OrreryMcpError } from "./shared/inbox-wait.mjs";
import { parseBaseUrl, trimmed } from "./shared/credentials.mjs";
import { redact } from "./shared/hook-runtime.mjs";

function packageVersion() {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const VERSION = packageVersion();

function actionableMessage(error, url) {
  const raw = [error?.message, error?.cause?.message]
    .filter((part) => typeof part === "string" && part !== "")
    .join(": ");
  const safeUrl = typeof url === "string" ? url : url?.href ?? "the configured Orrery URL";
  if (/HTTP 401\b/i.test(raw)) {
    return "Orrery rejected the API key (HTTP 401). Check that the key is valid, "
      + "belongs to this workspace, and has not been revoked.";
  }
  if (/HTTP 403\b/i.test(raw)) {
    return "Orrery denied access (HTTP 403). Check the key's workspace scope and permissions.";
  }
  if (/HTTP 404\b/i.test(raw)) {
    return `Orrery did not find /mcp at ${safeUrl} (HTTP 404). `
      + "Check the URL, including any reverse-proxy subpath.";
  }
  if (/HTTP 5\d\d\b/i.test(raw)) {
    return `Orrery returned a server error at ${safeUrl} (${raw.match(/HTTP \d+/)?.[0] ?? "HTTP 5xx"}). `
      + "Check the server logs and try again.";
  }
  if (/redirect/i.test(raw)) {
    return "Orrery MCP refused a redirect. Point the URL directly at the Orrery server "
      + "instead of a redirecting alias.";
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network|abort|timed? ?out/i.test(raw)) {
    return `Could not reach Orrery at ${safeUrl}. Check the URL, DNS, network, and that the server is running.`;
  }
  if (error instanceof OrreryMcpError) return raw;
  return raw === "" ? `Could not verify Orrery MCP at ${safeUrl}.` : raw;
}

/**
 * Send `initialize` and `tools/list` to `${url}/mcp`.
 *
 * @param {object} options
 * @param {{ url: string | URL, key: string }} options.credentials
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.clientVersion]
 * @returns {Promise<{ ok: true, protocolVersion: string, toolCount: number, tools: string[] }
 *   | { ok: false, message: string }>}
 */
export async function verifyMcpConnectivity({
  credentials,
  fetchImpl = fetch,
  timeoutMs = 8000,
  clientVersion = VERSION,
} = {}) {
  const rawUrl = credentials?.url instanceof URL ? credentials.url.href : credentials?.url;
  const url = parseBaseUrl(rawUrl);
  const key = trimmed(credentials?.key);
  if (url === null) {
    return { ok: false, message: "The Orrery URL is not a valid HTTP(S) base URL." };
  }
  if (key === null) {
    return { ok: false, message: "The Orrery API key is missing." };
  }

  const client = createMcpClient({
    fetchImpl,
    timeoutMs,
    resolveCredentialsImpl: async () => ({ url, key }),
  });

  try {
    const initialized = await client.forward({
      jsonrpc: "2.0",
      id: "orrery-installer-initialize",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "orrery-installer", version: clientVersion },
      },
    });
    if (initialized.error) {
      return {
        ok: false,
        message: redact(
          `Orrery MCP initialize failed: ${initialized.error.message ?? "unknown error"}.`,
        ),
      };
    }
    const negotiated = typeof initialized.result?.protocolVersion === "string"
      ? initialized.result.protocolVersion
      : "2025-06-18";

    const listed = await client.forward({
      jsonrpc: "2.0",
      id: "orrery-installer-tools-list",
      method: "tools/list",
      params: {},
    });
    if (listed.error) {
      return {
        ok: false,
        message: redact(
          `Orrery MCP tools/list failed: ${listed.error.message ?? "unknown error"}.`,
        ),
      };
    }
    const tools = Array.isArray(listed.result?.tools)
      ? listed.result.tools
        .map((tool) => tool?.name)
        .filter((name) => typeof name === "string" && name !== "")
      : [];
    return {
      ok: true,
      protocolVersion: negotiated,
      toolCount: tools.length,
      tools,
    };
  } catch (error) {
    return { ok: false, message: redact(actionableMessage(error, url)) };
  }
}
