// CLI orchestration for the Orrery Integrations installer.
//
// The CLI never prints a raw key. `--json` output is secret-free, non-JSON
// warnings go to stderr, and every credential value stays in memory only.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseArgs, usage } from "./args.mjs";
import { inspectExistingCredentials, writeConfigCredentials } from "./credentials-store.mjs";
import { createHarnessContext, detectAllHarnesses, getHarness } from "./harnesses.mjs";
import { runInteractiveInstaller } from "./tui.mjs";
import { verifyMcpConnectivity } from "./verify-mcp.mjs";
import {
  CREDENTIAL_ENV_VARS,
  resolveCredentials,
  trimmed,
} from "./shared/credentials.mjs";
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

export const VERSION = packageVersion();

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function diskEnvironment(configPath, env) {
  const diskEnv = { ...env };
  for (const name of CREDENTIAL_ENV_VARS) delete diskEnv[name];
  diskEnv.ORRERY_CONFIG_FILE = configPath;
  return diskEnv;
}

async function readStdinText(input) {
  let text = "";
  input.setEncoding?.("utf8");
  for await (const chunk of input) text += chunk;
  return text;
}

async function readKeySource({ options, env, stdin }) {
  if (options.keyEnv !== null) {
    const value = trimmed(env[options.keyEnv]);
    if (value === null) {
      throw new Error(`Environment variable ${options.keyEnv} is not set or is empty.`);
    }
    return { key: value };
  }
  if (options.keyStdin) {
    const value = trimmed(await readStdinText(stdin));
    if (value === null) throw new Error("No API key was read from stdin.");
    return { key: value };
  }
  if (options.keyFile !== null) return { key: null };
  return { key: null };
}

function hasKeySource(options) {
  return options.keyFile !== null || options.keyEnv !== null || options.keyStdin;
}

/**
 * Resolve or write the Credential Source for a non-interactive run.
 * Returns only `{ url, key }` plus a secret-free write summary.
 */
async function prepareCredentials({
  options,
  status,
  env,
  platform,
  stdin,
  fs,
}) {
  const readFileImpl = fs?.readFile ?? readFile;
  let url = options.url;
  const keySource = hasKeySource(options);
  if (url === null && keySource) {
    if (status.config.valid) url = status.config.url;
    else {
      throw new Error(
        "--key-file, --key-env, and --key-stdin require --url when no valid "
          + `config.json exists at ${status.config.path ?? "the default path"}.`,
      );
    }
  }

  if (url !== null) {
    if (!keySource) {
      throw new Error("Provide the API key with --key-stdin, --key-env, or --key-file.");
    }
    const input = await readKeySource({ options, env, stdin });
    const write = await writeConfigCredentials({
      url,
      key: input.key,
      keyFile: options.keyFile,
      configPath: options.configFile,
      platform,
      env,
      dryRun: options.dryRun,
      fs: fs ?? undefined,
    });
    let key = input.key;
    if (key === null) {
      try {
        key = trimmed(await readFileImpl(write.keyFile, "utf8"));
      } catch {
        throw new Error(`Could not read the Orrery key file ${write.keyFile}.`);
      }
      if (key === null) throw new Error(`The Orrery key file ${write.keyFile} is empty.`);
    }
    return {
      credentials: { url: write.url, key },
      write,
      source: "config",
    };
  }

  if (status.config.valid && status.config.keyReadable) {
    const credentials = await resolveCredentials({
      env: diskEnvironment(status.config.path, env),
      platform,
    });
    return { credentials, write: null, source: "config" };
  }
  if (status.envActive) {
    const credentials = await resolveCredentials({ env, platform });
    return { credentials, write: null, source: "env" };
  }
  throw new Error(
    "Orrery is not configured. Pass --url with --key-stdin, --key-env, or --key-file, "
      + "or run the interactive installer in a terminal.",
  );
}

function listPayload(detections, status) {
  return {
    version: VERSION,
    harnesses: detections.map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      detected: entry.detected,
      detail: entry.detail,
    })),
    credentials: {
      envActive: status.envActive,
      activeVariables: status.activeVariables,
      warning: status.warning,
      config: {
        path: status.config.path,
        exists: status.config.exists,
        valid: status.config.valid,
        keyReadable: status.config.keyReadable,
        url: status.config.url,
        message: status.config.message,
      },
    },
  };
}

function printListHuman(detections, status, stdout) {
  writeLine(stdout, "Harnesses:");
  for (const entry of detections) {
    const mark = entry.detected ? "x" : " ";
    writeLine(
      stdout,
      `  [${mark}] ${entry.id.padEnd(12)} ${entry.name}${entry.detected ? "" : " (not detected)"}`,
    );
    writeLine(stdout, `        ${entry.detail}`);
  }
  writeLine(stdout, "");
  writeLine(stdout, "Credential Source:");
  const config = status.config;
  const configState = config.path === null
    ? "unavailable (no HOME/APPDATA and no --config-file)"
    : !config.exists
      ? `${config.path} (missing)`
      : config.valid
        ? `${config.path} (valid${config.keyReadable ? ", key file readable" : ", key file unreadable"})`
        : `${config.path} (invalid: ${config.message})`;
  writeLine(stdout, `  config: ${configState}`);
  writeLine(
    stdout,
    `  environment: ${status.envActive ? status.activeVariables.join(", ") : "none"}`,
  );
  if (status.warning) writeLine(stdout, `  warning: ${status.warning}`);
}

function planSummary(plan) {
  return {
    id: plan.id,
    mode: plan.mode,
    manual: plan.manual,
    source: plan.source,
    commands: plan.commands,
    steps: plan.steps,
    message: plan.summary,
  };
}

function sanitizeResult(id, result) {
  return {
    id,
    ok: result.ok === true,
    manual: result.manual === true,
    message: result.message ?? null,
    commands: result.commands ?? result.plan?.commands ?? [],
    steps: result.steps ?? result.plan?.steps ?? [],
    notes: result.notes ?? [],
  };
}

async function installSelected({ selected, context, options, stdout, stderr }) {
  const results = [];
  for (const id of selected) {
    const harness = getHarness(id);
    if (harness === null) {
      const message = `Unknown Integration: ${id}`;
      writeLine(stderr, `error: ${message}`);
      results.push({ id, ok: false, manual: false, message, commands: [], steps: [], notes: [] });
      continue;
    }

    if (options.dryRun) {
      let plan;
      try {
        plan = await harness.planInstall(context);
      } catch (error) {
        const message = redact(error?.message ?? `${harness.name} could not be planned.`);
        writeLine(stderr, `error: ${harness.name}: ${message}`);
        results.push({
          id, ok: false, manual: false, message, commands: [], steps: [], notes: [],
        });
        continue;
      }
      const notes = plan.mode === "error" ? [] : await harness.postInstallNotes(context);
      const result = sanitizeResult(id, {
        ok: plan.mode !== "error",
        manual: plan.manual,
        message: plan.summary,
        commands: plan.commands,
        steps: plan.steps,
        notes,
      });
      results.push({ ...result, plan: planSummary(plan) });
      continue;
    }

    let installed;
    try {
      installed = await harness.install(context);
    } catch (error) {
      installed = {
        ok: false,
        manual: false,
        message: redact(error?.message ?? `${harness.name} failed.`),
      };
    }
    const notes = installed.ok ? await harness.postInstallNotes(context) : [];
    const result = sanitizeResult(id, { ...installed, notes });
    results.push(result);
    if (!result.ok) writeLine(stderr, `error: ${harness.name}: ${result.message}`);
  }
  return results;
}

function printCredentialSummary(prepared, stdout) {
  if (prepared.write === null) {
    writeLine(stdout, `Credentials: reused the ${prepared.source} Credential Source.`);
    return;
  }
  writeLine(stdout, `Credentials: ${prepared.source} at ${prepared.write.configPath}`);
  for (const write of prepared.write.writes) {
    const secret = write.secret ? ", secret contents redacted" : "";
    writeLine(stdout, `  ${write.action} ${write.path} (mode ${write.mode}${secret})`);
  }
}

function printInstallHuman({ summary, prepared, stdout, stderr }) {
  writeLine(
    stdout,
    summary.dryRun
      ? "Dry run: no files were written and no install commands were executed."
      : `Orrery Integrations for ${summary.installed.length} Harness(es):`,
  );
  printCredentialSummary(prepared, stdout);
  writeLine(stdout, "");
  for (const result of summary.results) {
    const label = result.manual ? "manual" : result.ok ? "ok" : "failed";
    writeLine(stdout, `[${label}] ${result.id}${result.message ? ` — ${result.message}` : ""}`);
    for (const command of result.commands ?? []) {
      writeLine(stdout, `  ${summary.dryRun ? "would run" : "ran"}: ${command.display}`);
    }
    for (const step of result.steps ?? []) writeLine(stdout, `  - ${step}`);
    if (result.notes.length > 0) {
      writeLine(stdout, "  Next steps:");
      for (const note of result.notes) writeLine(stdout, `  - ${note}`);
    }
  }
  writeLine(stdout, "");
  if (summary.verification.skipped) {
    writeLine(stdout, `Verification: ${summary.verification.message}`);
  } else if (summary.verification.ok) {
    writeLine(
      stdout,
      `Verification: connected to /mcp (protocol ${summary.verification.protocolVersion}, `
        + `${summary.verification.toolCount} tools).`,
    );
  } else {
    writeLine(stderr, `Verification failed: ${summary.verification.message}`);
  }
}

/**
 * Run the installer CLI.
 *
 * @param {string[]} argv
 * @param {object} [overrides] dependency injection for tests and embedding.
 * @returns {Promise<number>} process exit code.
 */
export async function runCli(argv = [], overrides = {}) {
  const env = overrides.env ?? process.env;
  const platform = overrides.platform ?? process.platform;
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const stdin = overrides.stdin ?? process.stdin;
  const fs = overrides.fs ?? null;

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    for (const error of parsed.errors) writeLine(stderr, `error: ${error}`);
    writeLine(stderr, "");
    stderr.write(usage());
    return 2;
  }
  const { options } = parsed;
  if (options.help) {
    stdout.write(usage());
    return 0;
  }
  if (options.version) {
    writeLine(stdout, `@forge-orbit/orrery-integrations ${VERSION}`);
    return 0;
  }

  const context = createHarnessContext({
    env,
    platform,
    cwd: overrides.cwd ?? process.cwd(),
    packageRoot: overrides.packageRoot,
    repoRoot: overrides.repoRoot,
    source: options.source,
    dryRun: options.dryRun,
    run: overrides.runCommand ?? null,
    which: overrides.which ?? null,
    directoryExists: overrides.directoryExists ?? null,
  });
  const status = await inspectExistingCredentials({
    env,
    platform,
    configFile: options.configFile,
    cwd: overrides.cwd ?? process.cwd(),
    fs: fs ?? undefined,
  });
  const detections = await detectAllHarnesses(context);

  if (options.list) {
    if (options.json) {
      stdout.write(`${JSON.stringify(listPayload(detections, status), null, 2)}\n`);
    } else {
      printListHuman(detections, status, stdout);
    }
    return 0;
  }

  const detectedIds = detections.filter((entry) => entry.detected).map((entry) => entry.id);
  const selected = options.harnesses.length > 0
    ? options.harnesses
    : options.allDetected
      ? detectedIds
      : [];

  if (selected.length === 0 && options.harnesses.length === 0 && !options.allDetected) {
    const interactive = overrides.ui != null || (stdin.isTTY === true && stdout.isTTY === true);
    if (!interactive) {
      writeLine(
        stderr,
        "error: No Harness selected and no TTY is available. "
          + "Pass --harness <list> or --all-detected, or run in a terminal.",
      );
      return 2;
    }
    const summary = await runInteractiveInstaller({
      context,
      options,
      ui: overrides.ui ?? null,
      env,
      platform,
      configFile: options.configFile,
      verify: options.verify,
      input: stdin,
      output: stdout,
      inspect: overrides.inspectCredentials ?? inspectExistingCredentials,
      writeCredentials: overrides.writeCredentials ?? writeConfigCredentials,
      verifyConnectivity: overrides.verifyConnectivity ?? verifyMcpConnectivity,
    });
    if (options.json) stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary.ok ? 0 : 1;
  }

  if (selected.length === 0) {
    writeLine(stderr, "error: No Harness was detected on PATH. Pass --harness to choose explicitly.");
    return 2;
  }

  const detected = new Set(detectedIds);
  for (const id of selected) {
    if (!detected.has(id)) {
      writeLine(stderr, `warning: ${id} was not detected on PATH; attempting the native install anyway.`);
    }
  }

  let prepared;
  try {
    prepared = await prepareCredentials({
      options,
      status,
      env,
      platform,
      stdin,
      fs,
    });
  } catch (error) {
    writeLine(stderr, `error: ${redact(error?.message ?? "Credential setup failed.")}`);
    return 2;
  }
  if (status.warning) writeLine(stderr, `warning: ${status.warning}`);

  const results = await installSelected({
    selected,
    context,
    options,
    stdout,
    stderr,
  });

  let verification;
  if (options.dryRun) {
    verification = { ok: true, skipped: true, message: "dry run; not contacted" };
  } else if (!options.verify) {
    verification = { ok: true, skipped: true, message: "skipped with --no-verify" };
  } else {
    const check = await (overrides.verifyConnectivity ?? verifyMcpConnectivity)({
      credentials: prepared.credentials,
      fetchImpl: overrides.fetchImpl,
    });
    verification = check.ok
      ? {
        ok: true,
        skipped: false,
        protocolVersion: check.protocolVersion,
        toolCount: check.toolCount,
        tools: check.tools,
      }
      : { ok: false, skipped: false, message: check.message };
  }

  const failures = results.filter((result) => !result.ok);
  const summary = {
    ok: failures.length === 0 && (verification.ok || verification.skipped === true),
    version: VERSION,
    dryRun: options.dryRun,
    selected,
    installed: results.filter((result) => result.ok).map((result) => result.id),
    results: results.map((result) => {
      const { plan, ...rest } = result;
      return { ...rest, plan };
    }),
    credentials: {
      source: prepared.source,
      url: prepared.credentials.url instanceof URL
        ? prepared.credentials.url.href
        : prepared.credentials.url,
      configPath: prepared.write?.configPath ?? status.config.path,
      keyFile: prepared.write?.keyFile ?? status.config.keyFile,
      writes: prepared.write?.writes ?? [],
    },
    verification,
    warning: status.warning,
  };

  if (options.json) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    printInstallHuman({ summary, prepared, stdout, stderr });
  }
  return summary.ok ? 0 : 1;
}
