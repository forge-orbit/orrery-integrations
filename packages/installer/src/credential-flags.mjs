// Shared key-input handling for the interactive and non-interactive paths.
import { readFile } from "node:fs/promises";
import { trimmed } from "./shared/credentials.mjs";

/** True when a CLI key flag was supplied. */
export function hasKeySource(options) {
  return options.keyFile != null || options.keyEnv != null || options.keyStdin === true;
}

/**
 * Read a key from `--key-env` or `--key-stdin`. `--key-file` returns no key
 * here because the credential writer verifies and references that file.
 */
export async function readKeyInput({
  options,
  env,
  stdin,
}) {
  if (options.keyEnv != null) {
    const value = trimmed(env[options.keyEnv]);
    if (value === null) {
      throw new Error(`Environment variable ${options.keyEnv} is not set or is empty.`);
    }
    return { key: value };
  }
  if (options.keyStdin === true) {
    let text = "";
    stdin.setEncoding?.("utf8");
    for await (const chunk of stdin) text += chunk;
    const value = trimmed(text);
    if (value === null) throw new Error("No API key was read from stdin.");
    return { key: value };
  }
  return { key: null };
}

/** Read an existing key file for verification, without ever printing it. */
export async function readKeyFile(keyFile, { readFileImpl = readFile } = {}) {
  let text;
  try {
    text = await readFileImpl(keyFile, "utf8");
  } catch {
    throw new Error(`Could not read the Orrery key file ${keyFile}.`);
  }
  const key = trimmed(text);
  if (key === null) throw new Error(`The Orrery key file ${keyFile} is empty.`);
  return key;
}
