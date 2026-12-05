// Zero-dependency argument parser for the Orrery Integrations installer.
//
// The parser is pure: it turns argv into a validated options object without
// touching the filesystem, the environment, or any prompt library. Keeping it
// pure lets the zero-install test suite exercise every flag on Node 22+ with no
// `node_modules`.
//
// Raw `--key <secret>` is deliberately unsupported: a secret on argv leaks into
// `ps` output and shell history. Use `--key-stdin`, `--key-env`, or `--key-file`.
import { HARNESS_IDS } from "./ids.mjs";

export { HARNESS_IDS };

/** Install sources understood by `--source`. */
export const INSTALL_SOURCES = Object.freeze(["bundled", "remote"]);

/** Top-level CLI subcommands (`add` aliases `install`; `uninstall` aliases `remove`). */
export const COMMANDS = Object.freeze([
  "install",
  "add",
  "remove",
  "uninstall",
  "set-url",
  "config",
]);

function normalizeCommand(raw) {
  if (raw === "add") return "install";
  if (raw === "uninstall") return "remove";
  return raw;
}

const VALUE_FLAGS = new Set([
  "--harness",
  "--url",
  "--key-file",
  "--key-env",
  "--config-file",
  "--source",
]);

const BOOLEAN_FLAGS = new Set([
  "--all-detected",
  "--key-stdin",
  "--verify",
  "--no-verify",
  "--dry-run",
  "--yes",
  "--list",
  "--json",
  "--help",
  "--version",
]);

function emptyOptions() {
  return {
    command: null,
    harnesses: [],
    allDetected: false,
    url: null,
    keyFile: null,
    keyEnv: null,
    keyStdin: false,
    configFile: null,
    source: null,
    verify: true,
    dryRun: false,
    yes: false,
    list: false,
    json: false,
    help: false,
    version: false,
  };
}

function splitFlag(argument) {
  const index = argument.indexOf("=");
  if (index === -1) return { name: argument, inline: undefined };
  return { name: argument.slice(0, index), inline: argument.slice(index + 1) };
}

/** Parse one `--harness` (or positional harness) value into validated IDs without duplicates. */
function parseHarnessValue(value, options, errors, label = "--harness") {
  if (value.trim() === "") {
    errors.push(`${label} requires at least one Integration ID.`);
    return;
  }
  for (const raw of value.split(",")) {
    const id = raw.trim();
    if (id === "") continue;
    if (!HARNESS_IDS.includes(id)) {
      errors.push(`Unknown Integration ID for ${label}: ${id}`);
      continue;
    }
    if (!options.harnesses.includes(id)) options.harnesses.push(id);
  }
}

/**
 * Parse installer argv.
 *
 * @param {string[]} [argv]
 * @returns {{ ok: boolean, options: object, errors: string[] }}
 */
export function parseArgs(argv = []) {
  const options = emptyOptions();
  const errors = [];
  const keySources = new Set();
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index] ?? "");
    if (argument === "--") {
      for (const rest of argv.slice(index + 1)) {
        positionals.push(String(rest));
      }
      break;
    }
    if (!argument.startsWith("-")) {
      if (options.command === null && positionals.length === 0 && COMMANDS.includes(argument)) {
        options.command = normalizeCommand(argument);
      } else {
        positionals.push(argument);
      }
      continue;
    }
    if (argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "-v") {
      options.version = true;
      continue;
    }
    const { name, inline } = splitFlag(argument);
    if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name) && name !== "--key") {
      errors.push(`Unknown argument: ${name}`);
      continue;
    }
    if (name === "--key") {
      errors.push(
        "Raw --key is not supported because it leaks the secret into process listings and shell history. "
          + "Use --key-stdin, --key-env <VAR>, or --key-file <path>.",
      );
      continue;
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) {
        errors.push(`${name} does not take a value.`);
        continue;
      }
      switch (name) {
        case "--all-detected":
          options.allDetected = true;
          break;
        case "--key-stdin":
          keySources.add("--key-stdin");
          options.keyStdin = true;
          break;
        case "--verify":
          options.verify = true;
          break;
        case "--no-verify":
          options.verify = false;
          break;
        case "--dry-run":
          options.dryRun = true;
          break;
        case "--yes":
          options.yes = true;
          break;
        case "--list":
          options.list = true;
          break;
        case "--json":
          options.json = true;
          break;
        case "--help":
          options.help = true;
          break;
        case "--version":
          options.version = true;
          break;
        default:
          break;
      }
      continue;
    }

    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || String(next).startsWith("--")) {
        errors.push(`${name} requires a value.`);
        continue;
      }
      value = String(next);
      index += 1;
    }

    switch (name) {
      case "--harness":
        parseHarnessValue(value, options, errors);
        break;
      case "--url":
        if (value.trim() === "") errors.push("--url requires a non-empty value.");
        else options.url = value.trim();
        break;
      case "--key-file":
        if (value.trim() === "") errors.push("--key-file requires a non-empty path.");
        else {
          keySources.add("--key-file");
          options.keyFile = value.trim();
        }
        break;
      case "--key-env":
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.trim())) {
          errors.push("--key-env requires a valid environment variable name.");
        } else {
          keySources.add("--key-env");
          options.keyEnv = value.trim();
        }
        break;
      case "--config-file":
        if (value.trim() === "") errors.push("--config-file requires a non-empty path.");
        else options.configFile = value.trim();
        break;
      case "--source":
        if (!INSTALL_SOURCES.includes(value.trim())) {
          errors.push(`--source must be one of: ${INSTALL_SOURCES.join(", ")}.`);
        } else {
          options.source = value.trim();
        }
        break;
      default:
        break;
    }
  }

  if (options.command === "install" || options.command === "remove") {
    for (const positional of positionals) {
      parseHarnessValue(positional, options, errors, options.command);
    }
  } else if (options.command === "set-url") {
    for (const positional of positionals) {
      if (options.url === null) {
        if (positional.trim() === "") errors.push("set-url requires a non-empty URL.");
        else options.url = positional.trim();
      } else {
        errors.push(`Unexpected positional argument: ${positional}`);
      }
    }
    if (!options.help && options.url === null) {
      errors.push("set-url requires a URL (for example: orrery-integrations set-url https://orrery.example.com).");
    }
  } else {
    for (const positional of positionals) {
      errors.push(`Unexpected positional argument: ${positional}`);
    }
  }

  if (keySources.size > 1) {
    errors.push("Use only one of --key-file, --key-env, or --key-stdin.");
  }
  if (options.allDetected && options.harnesses.length > 0) {
    errors.push("Use either --harness or --all-detected, not both.");
  }

  return { ok: errors.length === 0, options, errors };
}

/** Human-readable usage text for `--help` and usage errors. */
export function usage() {
  return `Usage: orrery-integrations [command] [options]

Interactively detect Harnesses, add or remove their Orrery Integrations,
update your ADR 0001 Credential Source (URL / API key), and verify /mcp.

Commands:
  (default)                Open the interactive TUI (or install via flags).
  add <harness...>         Install one or more Integrations (alias: install).
  remove <harness...>      Uninstall one or more Integrations (alias: uninstall).
  set-url <url>            Change the Orrery server URL in config.json while
                           keeping the existing API key file, then verify /mcp.
  config                   Inspect or update Orrery URL and/or API key.

Options:
  --harness <list>         Comma-separated or repeatable Integration IDs:
                           ${HARNESS_IDS.join(", ")}
  --all-detected           Select every Harness detected on PATH.
  --url <url>              Orrery base URL (http/https, subpaths preserved).
  --key-file <path>        Reuse an existing key file; verify it is readable.
  --key-env <VAR>          Read the API key from an environment variable, then
                           write it to a 0600 key file.
  --key-stdin              Read the API key from stdin, then write it to a 0600
                           key file. Raw --key is intentionally unsupported.
  --config-file <path>     Override the config.json path (ADR 0001 default).
  --source <bundled|remote>
                           Use a staged/checked-out bundle or each Harness's
                           native remote package.
  --verify                 Verify /mcp after setup or URL change (default).
  --no-verify              Skip the /mcp verification step.
  --dry-run                Print planned file writes and commands only.
  --yes                    Skip the interactive confirmation.
  --list                   List detected Harnesses and credential status.
  --json                   Emit machine-readable output (secret-free).
  --help, -h               Show this help.
  --version, -v            Print the installed version.

Examples:
  npx @forge-orbit/orrery-integrations
  npx @forge-orbit/orrery-integrations add claude-code hermes
  npx @forge-orbit/orrery-integrations remove hermes codex
  npx @forge-orbit/orrery-integrations set-url https://orrery.example.com
  npx @forge-orbit/orrery-integrations config --key-env ORRERY_API_KEY
  npx @forge-orbit/orrery-integrations --list --json

Never pass a raw key on the command line. The installer never prints a key.
`;
}
