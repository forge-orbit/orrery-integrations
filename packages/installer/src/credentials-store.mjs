// Secret-safe credential setup for the Orrery installer.
//
// This module is a thin layer over the canonical ADR 0001 resolver in
// `./shared/credentials.mjs`. It can inspect an existing Credential Source and
// atomically write `config.json` plus a restricted key file, but it never
// returns, prints, or serializes a raw key. Inline keys inside `config.json`
// remain rejected by the shared parser.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  CREDENTIAL_ENV_VARS,
  configFilePath,
  expandTilde,
  parseBaseUrl,
  parseConfig,
  trimmed,
  usesEnvCredentialSource,
} from "./shared/credentials.mjs";
import { redact } from "./shared/hook-runtime.mjs";

const DEFAULT_FS = Object.freeze({
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
});

function pathFor(platform) {
  return platform === "win32" ? win32 : posix;
}

/**
 * Build an environment that forces the config-file Credential Source after
 * inspection proved no ORRERY_* variable is active. Callers must never use this
 * to bypass an active environment source (ADR 0001).
 */
export function diskCredentialEnvironment(configPath, env) {
  const diskEnv = { ...env };
  for (const name of CREDENTIAL_ENV_VARS) delete diskEnv[name];
  diskEnv.ORRERY_CONFIG_FILE = configPath;
  return diskEnv;
}

function resolveUserPath(value, env, platform, cwd) {
  const expanded = expandTilde(value, env, platform);
  if (expanded === null) return null;
  const path = pathFor(platform);
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

function configPathFor({ configFile = null, env, platform, cwd }) {
  if (configFile === null || configFile === undefined) return configFilePath(env, platform);
  return resolveUserPath(configFile, env, platform, cwd);
}

/** A masked, JSON-safe view of an existing Credential Source. Never a key. */
export async function inspectExistingCredentials({
  env = process.env,
  platform = process.platform,
  configFile = null,
  cwd = process.cwd(),
  fs = DEFAULT_FS,
} = {}) {
  const activeVariables = CREDENTIAL_ENV_VARS.filter((name) => trimmed(env[name]) !== null);
  const envActive = activeVariables.length > 0 || usesEnvCredentialSource(env);
  const path = configPathFor({ configFile, env, platform, cwd });
  const config = {
    path,
    exists: false,
    valid: false,
    keyReadable: false,
    url: null,
    keyFile: null,
    message: null,
  };

  if (path !== null) {
    let text = null;
    try {
      text = await fs.readFile(path, "utf8");
      config.exists = true;
    } catch {
      config.exists = false;
    }
    if (text !== null) {
      try {
        const parsed = parseConfig(text, path, env, platform);
        config.valid = true;
        config.url = parsed.url.href;
        config.keyFile = parsed.keyFile;
        try {
          const keyText = await fs.readFile(parsed.keyFile, "utf8");
          config.keyReadable = trimmed(keyText) !== null;
        } catch {
          config.keyReadable = false;
        }
      } catch (error) {
        config.message = redact(error?.message ?? `${path} is not a valid Orrery config file.`);
      }
    }
  }

  let warning = null;
  if (envActive) {
    const names = activeVariables.length > 0 ? activeVariables.join(", ") : "ORRERY_*";
    warning = `Active ${names} environment variable(s) take precedence over config.json `
      + "(ADR 0001). Unset them to use the config file Credential Source.";
    if (config.valid) {
      warning += ` The installer can still update ${config.path}, but the update will not `
        + "take effect until those variables are unset.";
    }
  }
  return {
    envActive,
    activeVariables,
    config,
    warning,
  };
}

function relativeReference(configDirectory, keyFile, platform) {
  const path = pathFor(platform);
  const relative = path.relative(configDirectory, keyFile);
  if (relative === "") return path.basename(keyFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return keyFile;
  return relative.split(path.sep).join("/");
}

async function ensurePrivateDirectory(fs, directory, platform) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Tighten the dedicated Orrery directory; never chmod an unrelated parent
  // such as a custom --config-file's home directory.
  if (platform !== "win32" && pathFor(platform).basename(directory) === "orrery") {
    await fs.chmod(directory, 0o700);
  }
}

async function writeAtomic(fs, target, contents, mode) {
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, contents, { mode, flag: "wx" });
    await fs.chmod(temporary, mode);
    await fs.rename(temporary, target);
    await fs.chmod(target, mode);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Write an ADR 0001 Credential Source. Either `key` is supplied (and written to
 * a private file), or `keyFile` points at an existing readable, non-empty key
 * file that is reused without copying its contents.
 *
 * @returns {Promise<{
 *   ok: true,
 *   dryRun: boolean,
 *   url: string,
 *   configPath: string,
 *   keyFile: string,
 *   apiKeyFile: string,
 *   wroteKey: boolean,
 *   writes: Array<{ path: string, mode: string, secret: boolean, action: string }>,
 * }>}
 */
export async function writeConfigCredentials({
  url,
  key = null,
  keyFile = null,
  configPath = null,
  platform = process.platform,
  env = process.env,
  cwd = process.cwd(),
  dryRun = false,
  fs = DEFAULT_FS,
} = {}) {
  const parsedUrl = parseBaseUrl(url);
  if (parsedUrl === null) {
    throw new Error(
      "The Orrery URL must be an HTTP(S) base URL with no userinfo, query, or fragment.",
    );
  }
  const targetConfig = configPath === null || configPath === undefined
    ? configFilePath(env, platform)
    : resolveUserPath(configPath, env, platform, cwd);
  if (targetConfig === null) {
    throw new Error(
      "Cannot determine the Orrery config path. Set HOME (or APPDATA on Windows) "
        + "or pass --config-file.",
    );
  }

  const path = pathFor(platform);
  const configDirectory = path.dirname(targetConfig);
  const rawKey = trimmed(key);
  const writes = [];
  let targetKeyFile = null;
  let wroteKey = false;

  if (rawKey !== null) {
    targetKeyFile = keyFile === null || keyFile === undefined
      ? path.join(configDirectory, "agent.key")
      : resolveUserPath(keyFile, env, platform, cwd);
    if (targetKeyFile === null) throw new Error("The Orrery key file path is invalid.");
    wroteKey = true;
    writes.push({ path: targetKeyFile, mode: "0600", secret: true, action: "write" });
  } else {
    if (keyFile === null || keyFile === undefined) {
      throw new Error("Provide an API key via --key-stdin, --key-env, or --key-file.");
    }
    targetKeyFile = resolveUserPath(keyFile, env, platform, cwd);
    if (targetKeyFile === null) throw new Error("The Orrery key file path is invalid.");
    let text;
    try {
      text = await fs.readFile(targetKeyFile, "utf8");
    } catch {
      throw new Error(`Could not read the Orrery key file ${targetKeyFile}.`);
    }
    if (trimmed(text) === null) {
      throw new Error(`The Orrery key file ${targetKeyFile} is empty.`);
    }
  }
  writes.push({ path: targetConfig, mode: "0600", secret: false, action: "write" });

  const apiKeyFile = relativeReference(configDirectory, targetKeyFile, platform);
  const contents = {
    version: 1,
    url: parsedUrl.href,
    apiKeyFile,
  };

  if (!dryRun) {
    if (rawKey !== null) {
      await ensurePrivateDirectory(fs, path.dirname(targetKeyFile), platform);
      await writeAtomic(fs, targetKeyFile, `${rawKey}\n`, 0o600);
    }
    await ensurePrivateDirectory(fs, configDirectory, platform);
    await writeAtomic(fs, targetConfig, `${JSON.stringify(contents, null, 2)}\n`, 0o600);
  }

  return {
    ok: true,
    dryRun: dryRun === true,
    url: parsedUrl.href,
    configPath: targetConfig,
    keyFile: targetKeyFile,
    apiKeyFile,
    wroteKey,
    writes,
  };
}
