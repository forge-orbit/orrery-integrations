// Canonical Credential Source resolution for every Orrery Bridge Integration.
//
// Exactly one origin supplies connection details (ADR 0001): the process
// environment, or a local Orrery config file that references a separate secret
// key file. Values from the two origins are never combined, and there is no
// implicit `http://localhost:8080` default, so an API key is never transmitted
// to an unintended target.
//
// Zero dependencies on Node 22+. Synced verbatim into every Bridge
// Integration's `scripts/` directory by `node scripts/sync-shared.mjs`.
import { readFile as readFilePromise } from "node:fs/promises";
import { posix, win32 } from "node:path";

/** Environment variables whose presence selects the env Credential Source. */
export const CREDENTIAL_ENV_VARS = Object.freeze([
  "ORRERY_URL",
  "ORRERY_API_KEY",
  "ORRERY_AGENT_KEY",
  "ORRERY_API_KEY_FILE",
  "ORRERY_AGENT_KEY_FILE",
]);

/** Config-file fields that would place a raw secret inside `config.json`. */
const INLINE_KEY_FIELDS = Object.freeze([
  "apiKey",
  "agentKey",
  "key",
  "token",
  "secret",
  "password",
]);

const TRUTHY_OFF = new Set(["0", "false", "off", "no"]);

export class CredentialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

/** A non-blank trimmed string, or null. */
export function trimmed(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** True when an opt-in diagnostic switch such as ORRERY_HOOK_DEBUG is enabled. */
export function flagEnabled(value) {
  const raw = trimmed(value);
  return raw !== null && !TRUTHY_OFF.has(raw.toLowerCase());
}

function paths(platform) {
  return platform === "win32" ? win32 : posix;
}

export function homeDirectory(env, platform) {
  if (platform === "win32") return trimmed(env.USERPROFILE) ?? trimmed(env.HOME);
  return trimmed(env.HOME);
}

/** Expand a leading `~/` (or `~\` on Windows) to the platform home directory. */
export function expandTilde(value, env, platform) {
  const raw = trimmed(value);
  if (raw === null) return null;
  const home = homeDirectory(env, platform);
  if (home === null) return raw;
  if (raw === "~") return home;
  const prefixed = platform === "win32" ? /^[~][\\/]/ : /^[~]\//;
  return prefixed.test(raw) ? paths(platform).join(home, raw.slice(2)) : raw;
}

/**
 * The Orrery config file location: `ORRERY_CONFIG_FILE`, then
 * `$XDG_CONFIG_HOME/orrery/config.json`, then `%APPDATA%\orrery\config.json`
 * on Windows or `~/.config/orrery/config.json` on POSIX.
 */
export function configFilePath(env, platform) {
  const explicit = expandTilde(env.ORRERY_CONFIG_FILE, env, platform);
  if (explicit !== null) return explicit;
  const path = paths(platform);
  const xdg = expandTilde(env.XDG_CONFIG_HOME, env, platform);
  if (xdg !== null) return path.join(xdg, "orrery", "config.json");
  if (platform === "win32") {
    const appData = trimmed(env.APPDATA);
    return appData === null ? null : path.join(appData, "orrery", "config.json");
  }
  const home = homeDirectory(env, platform);
  return home === null ? null : path.join(home, ".config", "orrery", "config.json");
}

/** A strict http(s) base URL with no userinfo, query, or fragment; else null. */
export function parseBaseUrl(value) {
  const raw = trimmed(value);
  if (raw === null || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  return url;
}

/** Append `suffix` to a base URL while preserving a reverse-proxy subpath. */
export function withPath(base, suffix) {
  const url = new URL(base instanceof URL ? base.href : base);
  url.pathname = url.pathname.replace(/\/+$/, "") + suffix;
  return url;
}

/** Resolve `apiKeyFile` against the config file's directory, never the cwd. */
export function resolveKeyFile(value, configPath, env, platform) {
  const expanded = expandTilde(value, env, platform);
  if (expanded === null) return null;
  const path = paths(platform);
  return path.isAbsolute(expanded) ? expanded : path.resolve(path.dirname(configPath), expanded);
}

export function parseConfig(text, configPath, env, platform) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CredentialError("config-invalid", `${configPath} is not valid JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CredentialError("config-invalid", `${configPath} must contain a JSON object.`);
  }

  const inline = INLINE_KEY_FIELDS.find(
    (field) => Object.hasOwn(parsed, field) && parsed[field] !== null && parsed[field] !== undefined,
  );
  if (inline !== undefined) {
    throw new CredentialError(
      "config-inline-key",
      `${configPath} must not carry an inline "${inline}". Store the key in a restricted file and reference it with "apiKeyFile".`,
    );
  }
  if (parsed.version !== 1) {
    throw new CredentialError("config-invalid", `${configPath} must declare "version": 1.`);
  }
  const url = parseBaseUrl(parsed.url);
  if (url === null) {
    throw new CredentialError(
      "config-invalid",
      `${configPath} must declare an http(s) "url" with no userinfo, query, or fragment.`,
    );
  }
  const keyFile = resolveKeyFile(parsed.apiKeyFile, configPath, env, platform);
  if (keyFile === null) {
    throw new CredentialError("config-invalid", `${configPath} must declare "apiKeyFile".`);
  }
  return { url, keyFile };
}

/** True when any supported credential variable is non-empty after trimming. */
export function usesEnvCredentialSource(env) {
  return CREDENTIAL_ENV_VARS.some((name) => trimmed(env[name]) !== null);
}

/** The env-only key file path, or null when neither variable names one. */
function envKeyFilePath(env, platform) {
  return expandTilde(
    trimmed(env.ORRERY_API_KEY_FILE) ?? trimmed(env.ORRERY_AGENT_KEY_FILE),
    env,
    platform,
  );
}

/**
 * The env-only key. Never falls back to the config file.
 *
 * With `strict`, a configured key file that cannot be read or is empty raises
 * `key-unreadable`, matching how a `config.json` key file is treated. Without
 * it, every failure is null, for callers that only need a best-effort answer.
 */
async function loadEnvKey(env, platform, readFile, { strict }) {
  const inline = trimmed(env.ORRERY_API_KEY) ?? trimmed(env.ORRERY_AGENT_KEY);
  if (inline !== null) return inline;
  const file = envKeyFilePath(env, platform);
  if (file === null) return null;
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    if (strict) throw new CredentialError("key-unreadable", `Could not read the Orrery key file ${file}.`);
    return null;
  }
  const key = trimmed(text);
  if (key === null && strict) {
    throw new CredentialError("key-unreadable", `The Orrery key file ${file} is empty.`);
  }
  return key;
}

/** The env-only key, or null. Never falls back to the config file. */
export async function readEnvKey(env, platform = process.platform, readFile = readFilePromise) {
  return loadEnvKey(env, platform, readFile, { strict: false });
}

function unconfiguredMessage(configPath) {
  const where = configPath === null
    ? "the local Orrery config file"
    : `the local Orrery config file ${configPath}`;
  return (
    "Orrery is not configured. Set ORRERY_URL and ORRERY_API_KEY (or ORRERY_API_KEY_FILE) " +
    `in the environment, or create ${where} with { "version": 1, "url", "apiKeyFile" }.`
  );
}

/**
 * Resolve `{ source, url, key }` from exactly one Credential Source.
 * Throws `CredentialError` for every unconfigured, incomplete, or invalid case.
 */
export async function resolveCredentials(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const readFile = options.readFile ?? readFilePromise;
  const configPath = configFilePath(env, platform);

  if (usesEnvCredentialSource(env)) {
    const rawUrl = trimmed(env.ORRERY_URL);
    const url = parseBaseUrl(rawUrl);
    if (rawUrl !== null && url === null) {
      throw new CredentialError("env-invalid-url", "ORRERY_URL must be an HTTP or HTTPS base URL.");
    }
    const key = await loadEnvKey(env, platform, readFile, { strict: true });
    if (url === null || key === null) {
      const missing = url === null && key === null
        ? "Set ORRERY_URL and ORRERY_API_KEY (or ORRERY_API_KEY_FILE) for Orrery."
        : url === null
          ? "Set ORRERY_URL for Orrery."
          : "Set ORRERY_API_KEY or ORRERY_API_KEY_FILE for Orrery.";
      throw new CredentialError(
        "env-incomplete",
        `${missing} The environment Credential Source is never combined with ${configPath ?? "the local Orrery config file"}; ` +
          "unset every ORRERY_* credential variable to load credentials from disk instead.",
      );
    }
    return { source: "env", url, key };
  }

  if (configPath === null) throw new CredentialError("unconfigured", unconfiguredMessage(configPath));
  let text;
  try {
    text = await readFile(configPath, "utf8");
  } catch {
    throw new CredentialError("unconfigured", unconfiguredMessage(configPath));
  }

  const config = parseConfig(text, configPath, env, platform);
  let key;
  try {
    key = trimmed(await readFile(config.keyFile, "utf8"));
  } catch {
    throw new CredentialError(
      "key-unreadable",
      `Could not read the Orrery key file ${config.keyFile} referenced by ${configPath}.`,
    );
  }
  if (key === null) {
    throw new CredentialError(
      "key-unreadable",
      `The Orrery key file ${config.keyFile} referenced by ${configPath} is empty.`,
    );
  }
  return { source: "config", url: config.url, key, configPath, keyFile: config.keyFile };
}
