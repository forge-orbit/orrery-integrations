// Seam 4: pure cross-platform Credential Source unit tests.
//
// These exercise the canonical credentials module directly, including simulated
// Windows and POSIX platforms that Linux CI cannot spawn natively.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CREDENTIAL_ENV_VARS,
  CredentialError,
  configFilePath,
  expandTilde,
  parseBaseUrl,
  parseConfig,
  resolveCredentials,
  resolveKeyFile,
  usesEnvCredentialSource,
  withPath,
} from "./credentials.mjs";

const POSIX = "linux";
const WINDOWS = "win32";

function memoryFiles(files) {
  return async (path) => {
    if (!Object.hasOwn(files, path)) {
      const error = new Error(`ENOENT: no such file or directory, open '${path}'`);
      error.code = "ENOENT";
      throw error;
    }
    return files[path];
  };
}

test("an explicit ORRERY_CONFIG_FILE wins on every platform", () => {
  assert.equal(
    configFilePath({ ORRERY_CONFIG_FILE: "/etc/orrery/config.json" }, POSIX),
    "/etc/orrery/config.json",
  );
  assert.equal(
    configFilePath({ ORRERY_CONFIG_FILE: "C:\\orrery\\config.json", APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, WINDOWS),
    "C:\\orrery\\config.json",
  );
  // An empty or whitespace-only override is not an override.
  assert.equal(
    configFilePath({ ORRERY_CONFIG_FILE: "   ", XDG_CONFIG_HOME: "/xdg" }, POSIX),
    "/xdg/orrery/config.json",
  );
});

test("POSIX discovery prefers XDG_CONFIG_HOME and falls back to ~/.config", () => {
  assert.equal(
    configFilePath({ XDG_CONFIG_HOME: "/home/dev/.config-xdg", HOME: "/home/dev" }, POSIX),
    "/home/dev/.config-xdg/orrery/config.json",
  );
  assert.equal(
    configFilePath({ HOME: "/home/dev" }, POSIX),
    "/home/dev/.config/orrery/config.json",
  );
  assert.equal(configFilePath({}, POSIX), null);
});

test("XDG_CONFIG_HOME outranks %APPDATA% on Windows, per ADR 0001 precedence", () => {
  assert.equal(
    configFilePath({
      XDG_CONFIG_HOME: "C:\\xdg",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\dev",
    }, WINDOWS),
    "C:\\xdg\\orrery\\config.json",
  );
});

test("Windows discovery falls back to %APPDATA% and ignores the POSIX home layout", () => {
  assert.equal(
    configFilePath({ APPDATA: "C:\\Users\\dev\\AppData\\Roaming", HOME: "/home/dev" }, WINDOWS),
    "C:\\Users\\dev\\AppData\\Roaming\\orrery\\config.json",
  );
  assert.equal(
    configFilePath({ USERPROFILE: "C:\\Users\\dev" }, WINDOWS),
    null,
    "Windows has no home fallback when %APPDATA% is absent",
  );
  assert.equal(configFilePath({}, WINDOWS), null);
});

test("a leading tilde expands to the platform home directory", () => {
  assert.equal(expandTilde("~/keys/agent.key", { HOME: "/home/dev" }, POSIX), "/home/dev/keys/agent.key");
  assert.equal(expandTilde("~", { HOME: "/home/dev" }, POSIX), "/home/dev");
  assert.equal(expandTilde("~\\keys\\agent.key", { USERPROFILE: "C:\\Users\\dev" }, WINDOWS), "C:\\Users\\dev\\keys\\agent.key");
  // A tilde that is not a path prefix is left alone.
  assert.equal(expandTilde("/opt/~backup/agent.key", { HOME: "/home/dev" }, POSIX), "/opt/~backup/agent.key");
  assert.equal(expandTilde("~dev/agent.key", { HOME: "/home/dev" }, POSIX), "~dev/agent.key");
  assert.equal(expandTilde(null, { HOME: "/home/dev" }, POSIX), null);
});

test("a relative apiKeyFile resolves against the config file directory, never the cwd", () => {
  assert.equal(
    resolveKeyFile("keys/agent.key", "/home/dev/.config/orrery/config.json", {}, POSIX),
    "/home/dev/.config/orrery/keys/agent.key",
  );
  assert.equal(
    resolveKeyFile("./agent.key", "/home/dev/.config/orrery/config.json", {}, POSIX),
    "/home/dev/.config/orrery/agent.key",
  );
  assert.equal(
    resolveKeyFile("agent.key", "C:\\Users\\dev\\AppData\\Roaming\\orrery\\config.json", {}, WINDOWS),
    "C:\\Users\\dev\\AppData\\Roaming\\orrery\\agent.key",
  );
  // An absolute path is kept verbatim.
  assert.equal(
    resolveKeyFile("/run/secrets/agent.key", "/home/dev/.config/orrery/config.json", {}, POSIX),
    "/run/secrets/agent.key",
  );
  // A tilde-prefixed key file expands first, then stays absolute.
  assert.equal(
    resolveKeyFile("~/.orrery/agent.key", "/home/dev/.config/orrery/config.json", { HOME: "/home/dev" }, POSIX),
    "/home/dev/.orrery/agent.key",
  );
});

test("parseConfig requires version 1, a strict URL, and a key file reference", () => {
  const configPath = "/home/dev/.config/orrery/config.json";
  const config = parseConfig(
    JSON.stringify({ version: 1, url: "https://orrery.example.com/base", apiKeyFile: "keys/agent.key" }),
    configPath,
    { HOME: "/home/dev" },
    POSIX,
  );
  assert.equal(config.url.href, "https://orrery.example.com/base");
  assert.equal(config.keyFile, "/home/dev/.config/orrery/keys/agent.key");

  for (const [body, code] of [
    ["not json", "config-invalid"],
    ["[]", "config-invalid"],
    [JSON.stringify({ url: "https://orrery.example.com", apiKeyFile: "k" }), "config-invalid"],
    [JSON.stringify({ version: 2, url: "https://orrery.example.com", apiKeyFile: "k" }), "config-invalid"],
    [JSON.stringify({ version: 1, apiKeyFile: "k" }), "config-invalid"],
    [JSON.stringify({ version: 1, url: "ftp://orrery.example.com", apiKeyFile: "k" }), "config-invalid"],
    [JSON.stringify({ version: 1, url: "https://orrery.example.com" }), "config-invalid"],
  ]) {
    assert.throws(
      () => parseConfig(body, configPath, { HOME: "/home/dev" }, POSIX),
      (error) => error instanceof CredentialError && error.code === code,
      body,
    );
  }
});

test("parseConfig rejects an inline raw key so secrets stay out of the config file", () => {
  const configPath = "/home/dev/.config/orrery/config.json";
  for (const field of ["apiKey", "agentKey", "key", "token", "secret", "password"]) {
    const body = JSON.stringify({
      version: 1,
      url: "https://orrery.example.com",
      apiKeyFile: "keys/agent.key",
      [field]: "orr_ak_inline_secret",
    });
    assert.throws(
      () => parseConfig(body, configPath, {}, POSIX),
      (error) => error instanceof CredentialError && error.code === "config-inline-key",
      field,
    );
  }
});

test("parseBaseUrl accepts only plain http(s) base URLs and keeps subpaths", () => {
  assert.equal(parseBaseUrl("https://orrery.example.com/base/")?.href, "https://orrery.example.com/base/");
  assert.equal(parseBaseUrl("http://127.0.0.1:8080")?.href, "http://127.0.0.1:8080/");
  for (const rejected of [
    "",
    "   ",
    null,
    undefined,
    "orrery.example.com",
    "ftp://orrery.example.com",
    "file:///etc/passwd",
    "https://user:pass@orrery.example.com",
    "https://orrery.example.com?token=1",
    "https://orrery.example.com#fragment",
  ]) {
    assert.equal(parseBaseUrl(rejected), null, String(rejected));
  }
});

test("withPath appends to a reverse-proxied base path without dropping it", () => {
  assert.equal(
    withPath(parseBaseUrl("https://orrery.example.com/subpath"), "/api/runs/hook").href,
    "https://orrery.example.com/subpath/api/runs/hook",
  );
  assert.equal(
    withPath(parseBaseUrl("https://orrery.example.com/subpath///"), "/api/runs/hook").href,
    "https://orrery.example.com/subpath/api/runs/hook",
  );
  assert.equal(
    withPath(parseBaseUrl("https://orrery.example.com"), "/mcp").href,
    "https://orrery.example.com/mcp",
  );
});

test("any non-empty credential environment variable selects the env Credential Source", () => {
  assert.equal(usesEnvCredentialSource({}), false);
  assert.equal(usesEnvCredentialSource({ ORRERY_URL: "   " }), false);
  assert.equal(usesEnvCredentialSource({ ORRERY_URL: " https://orrery.example.com " }), true);
  for (const name of CREDENTIAL_ENV_VARS) {
    assert.equal(usesEnvCredentialSource({ [name]: "x" }), true, name);
  }
});

test("env-only resolution never reads the config file", async () => {
  let reads = 0;
  const readFile = async (path) => {
    reads += 1;
    return memoryFiles({ "/keys/agent.key": "file-key\n" })(path);
  };
  const resolved = await resolveCredentials({
    env: {
      ORRERY_URL: "https://orrery.example.com/base",
      ORRERY_API_KEY_FILE: "/keys/agent.key",
      ORRERY_CONFIG_FILE: "/etc/orrery/config.json",
    },
    platform: POSIX,
    readFile,
  });
  assert.equal(resolved.source, "env");
  assert.equal(resolved.key, "file-key");
  assert.equal(resolved.url.href, "https://orrery.example.com/base");
  assert.equal(reads, 1, "only the env key file may be read");
});

test("a partial env Credential Source fails instead of borrowing the config file", async () => {
  const configPath = "/etc/orrery/config.json";
  const files = memoryFiles({
    [configPath]: JSON.stringify({ version: 1, url: "https://disk.example.com", apiKeyFile: "agent.key" }),
    "/etc/orrery/agent.key": "disk-key",
  });
  for (const [env, code] of [
    [{ ORRERY_URL: "https://env.example.com" }, "env-incomplete"],
    [{ ORRERY_API_KEY: "env-key" }, "env-incomplete"],
    [{ ORRERY_AGENT_KEY: "env-key" }, "env-incomplete"],
    [{ ORRERY_AGENT_KEY_FILE: "/missing.key" }, "key-unreadable"],
    [{ ORRERY_URL: "https://env.example.com", ORRERY_API_KEY_FILE: "/missing.key" }, "key-unreadable"],
  ]) {
    const readPaths = [];
    const readFile = async (path) => {
      readPaths.push(path);
      return files(path);
    };
    await assert.rejects(
      () => resolveCredentials({ env: { ...env, ORRERY_CONFIG_FILE: configPath }, platform: POSIX, readFile }),
      (error) => error instanceof CredentialError && error.code === code,
      JSON.stringify(env),
    );
    assert.ok(!readPaths.includes(configPath), `${JSON.stringify(env)} must not read the config file`);
    assert.ok(!readPaths.includes("/etc/orrery/agent.key"), `${JSON.stringify(env)} must not read the disk key`);
  }
});

test("the env-incomplete message names the missing variable and the config-file alternative", async () => {
  await assert.rejects(
    () => resolveCredentials({
      env: { ORRERY_API_KEY: "env-key", ORRERY_CONFIG_FILE: "/etc/orrery/config.json" },
      platform: POSIX,
      readFile: memoryFiles({}),
    }),
    (error) => {
      assert.match(error.message, /Set ORRERY_URL/);
      assert.match(error.message, /\/etc\/orrery\/config\.json/);
      return true;
    },
  );
});

test("a non-empty but unusable ORRERY_URL is named as invalid, not as missing", async () => {
  const configPath = "/etc/orrery/config.json";
  const files = memoryFiles({
    [configPath]: JSON.stringify({ version: 1, url: "https://disk.example.com", apiKeyFile: "agent.key" }),
    "/etc/orrery/agent.key": "disk-key",
  });
  for (const url of [
    "ftp://orrery.example.com",
    "file:///etc/passwd",
    "orrery.example.com",
    "https://user:pass@orrery.example.com",
    "https://orrery.example.com?token=1",
    "https://orrery.example.com#fragment",
  ]) {
    const readPaths = [];
    const readFile = async (path) => {
      readPaths.push(path);
      return files(path);
    };
    await assert.rejects(
      () => resolveCredentials({
        env: { ORRERY_URL: url, ORRERY_API_KEY: "env-key", ORRERY_CONFIG_FILE: configPath },
        platform: POSIX,
        readFile,
      }),
      (error) => {
        assert.equal(error.code, "env-invalid-url", url);
        assert.equal(error.message, "ORRERY_URL must be an HTTP or HTTPS base URL.");
        return true;
      },
      url,
    );
    assert.deepEqual(readPaths, [], `${url} must not read the config file or its key`);
  }
});

test("an empty env key file is an error, not a reason to borrow the config file", async () => {
  const configPath = "/etc/orrery/config.json";
  for (const name of ["ORRERY_API_KEY_FILE", "ORRERY_AGENT_KEY_FILE"]) {
    const readPaths = [];
    const readFile = async (path) => {
      readPaths.push(path);
      if (path === "/keys/empty.key") return "   \n";
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    await assert.rejects(
      () => resolveCredentials({
        env: { ORRERY_URL: "https://env.example.com", [name]: "/keys/empty.key", ORRERY_CONFIG_FILE: configPath },
        platform: POSIX,
        readFile,
      }),
      (error) => {
        assert.equal(error.code, "key-unreadable", name);
        assert.match(error.message, /\/keys\/empty\.key is empty/);
        return true;
      },
      name,
    );
    assert.deepEqual(readPaths, ["/keys/empty.key"], `${name} must not read the config file`);
  }
});

test("with no env variables the config file is the only Credential Source", async () => {
  const configPath = "/home/dev/.config/orrery/config.json";
  const resolved = await resolveCredentials({
    env: { HOME: "/home/dev", ORRERY_CONFIG_FILE: configPath },
    platform: POSIX,
    readFile: memoryFiles({
      [configPath]: JSON.stringify({ version: 1, url: "https://disk.example.com/base", apiKeyFile: "keys/agent.key" }),
      "/home/dev/.config/orrery/keys/agent.key": "  disk-key\n",
    }),
  });
  assert.equal(resolved.source, "config");
  assert.equal(resolved.key, "disk-key");
  assert.equal(resolved.url.href, "https://disk.example.com/base");
  assert.equal(resolved.keyFile, "/home/dev/.config/orrery/keys/agent.key");
});

test("a missing or empty key file is an error, not a silent fallback", async () => {
  const configPath = "/etc/orrery/config.json";
  const body = JSON.stringify({ version: 1, url: "https://disk.example.com", apiKeyFile: "agent.key" });
  await assert.rejects(
    () => resolveCredentials({
      env: { ORRERY_CONFIG_FILE: configPath },
      platform: POSIX,
      readFile: memoryFiles({ [configPath]: body }),
    }),
    (error) => error instanceof CredentialError && error.code === "key-unreadable",
  );
  await assert.rejects(
    () => resolveCredentials({
      env: { ORRERY_CONFIG_FILE: configPath },
      platform: POSIX,
      readFile: memoryFiles({ [configPath]: body, "/etc/orrery/agent.key": "   \n" }),
    }),
    (error) => error instanceof CredentialError && error.code === "key-unreadable",
  );
});

test("an absent config file reports an actionable unconfigured error", async () => {
  await assert.rejects(
    () => resolveCredentials({
      env: { ORRERY_CONFIG_FILE: "/etc/orrery/config.json" },
      platform: POSIX,
      readFile: memoryFiles({}),
    }),
    (error) => {
      assert.equal(error.code, "unconfigured");
      assert.match(error.message, /Set ORRERY_URL/);
      assert.match(error.message, /\/etc\/orrery\/config\.json/);
      return true;
    },
  );
});

test("no implicit localhost default exists anywhere in the resolver", async () => {
  await assert.rejects(
    () => resolveCredentials({ env: {}, platform: POSIX, readFile: memoryFiles({}) }),
    (error) => error.code === "unconfigured",
  );
  await assert.rejects(
    () => resolveCredentials({ env: {}, platform: WINDOWS, readFile: memoryFiles({}) }),
    (error) => error.code === "unconfigured",
  );
});
