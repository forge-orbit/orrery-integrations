// CLI orchestration for the Orrery Integrations installer.
//
// The CLI never prints a raw key. `--json` output is secret-free, non-JSON
// warnings go to stderr, and every credential value stays in memory only.
import { parseArgs, usage } from "./args.mjs";
import {
  diskCredentialEnvironment,
  inspectExistingCredentials,
  writeConfigCredentials,
} from "./credentials-store.mjs";
import { hasKeySource, readKeyFile, readKeyInput } from "./credential-flags.mjs";
import {
  createHarnessContext,
  detectAllHarnesses,
  installHarnesses,
  uninstallHarnesses,
} from "./harnesses.mjs";
import { installSkills, removeSkills } from "./skills-store.mjs";
import { runInteractiveInstaller } from "./tui.mjs";
import { PACKAGE_VERSION } from "./version.mjs";
import { verifyMcpConnectivity } from "./verify-mcp.mjs";
import { resolveCredentials } from "./shared/credentials.mjs";
import { redact } from "./shared/hook-runtime.mjs";

export const VERSION = PACKAGE_VERSION;

function writeLine(stream, text) {
  stream.write(`${text}\n`);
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
    const input = await readKeyInput({ options, env, stdin });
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
    const key = input.key ?? await readKeyFile(write.keyFile, {
      readFileImpl: fs?.readFile,
    });
    return {
      credentials: { url: write.url, key },
      write,
      source: "config",
    };
  }

  // ADR 0001: any non-empty credential environment variable selects the env
  // source and completely shadows config.json, even a partial or invalid env.
  if (status.envActive) {
    const credentials = await resolveCredentials({ env, platform });
    return { credentials, write: null, source: "env" };
  }
  if (status.config.valid && status.config.keyReadable) {
    const credentials = await resolveCredentials({
      env: diskCredentialEnvironment(status.config.path, env),
      platform,
    });
    return { credentials, write: null, source: "config" };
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

async function verifyResult({ options, credentials, overrides }) {
  if (options.dryRun) {
    return { ok: true, skipped: true, message: "dry run; not contacted" };
  }
  if (!options.verify) {
    return { ok: true, skipped: true, message: "skipped with --no-verify" };
  }
  const check = await (overrides.verifyConnectivity ?? verifyMcpConnectivity)({
    credentials,
    fetchImpl: overrides.fetchImpl,
  });
  return check.ok
    ? {
      ok: true,
      skipped: false,
      protocolVersion: check.protocolVersion,
      toolCount: check.toolCount,
      tools: check.tools,
    }
    : { ok: false, skipped: false, message: check.message };
}

function printVerificationHuman(verification, stdout, stderr) {
  if (verification.skipped) {
    writeLine(stdout, `Verification: ${verification.message}`);
  } else if (verification.ok) {
    writeLine(
      stdout,
      `Verification: connected to /mcp (protocol ${verification.protocolVersion}, `
        + `${verification.toolCount} tools).`,
    );
  } else {
    writeLine(stderr, `Verification failed: ${verification.message}`);
  }
}

async function handleConfigUpdate({
  command,
  options,
  status,
  env,
  platform,
  stdin,
  stdout,
  stderr,
  fs,
  overrides,
}) {
  const keySource = hasKeySource(options);
  let url = options.url;
  let key = null;
  let keyFile = options.keyFile;

  if (url === null) {
    if (status.config.valid) url = status.config.url;
    else {
      throw new Error(
        `No valid config.json exists at ${status.config.path ?? "the default path"}. `
          + "Pass --url alongside --key-stdin, --key-env, or --key-file.",
      );
    }
  }

  if (keySource) {
    const input = await readKeyInput({ options, env, stdin });
    key = input.key;
  } else if (status.config.valid && status.config.keyReadable && status.config.keyFile) {
    keyFile = status.config.keyFile;
  } else {
    throw new Error(
      "No readable existing key file was found in config.json. "
        + "Provide the API key with --key-stdin, --key-env, or --key-file.",
    );
  }

  const write = await writeConfigCredentials({
    url,
    key,
    keyFile,
    configPath: options.configFile,
    platform,
    env,
    dryRun: options.dryRun,
    fs: fs ?? undefined,
  });
  const effectiveKey = key ?? await readKeyFile(write.keyFile, {
    readFileImpl: fs?.readFile,
  });
  if (status.warning) writeLine(stderr, `warning: ${status.warning}`);

  const verification = await verifyResult({
    options,
    credentials: { url: write.url, key: effectiveKey },
    overrides,
  });

  const summary = {
    ok: verification.ok || verification.skipped === true,
    command,
    version: VERSION,
    dryRun: options.dryRun,
    credentials: {
      source: "config",
      url: write.url,
      configPath: write.configPath,
      keyFile: write.keyFile,
      wroteKey: write.wroteKey,
      writes: write.writes,
    },
    verification,
    warning: status.warning,
  };

  if (options.json) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    writeLine(
      stdout,
      summary.dryRun
        ? "Dry run: no files were written."
        : `Updated Orrery URL to ${write.url}${write.wroteKey ? " and rotated the API key" : " (kept existing API key file)"}.`,
    );
    printCredentialSummary({ source: "config", write }, stdout);
    writeLine(stdout, "");
    printVerificationHuman(verification, stdout, stderr);
  }
  return summary.ok ? 0 : 1;
}

function printSkillsHuman(skills, stdout, stderr) {
  if (!skills || skills.skipped) return;
  if (!skills.ok) {
    writeLine(stderr, `Skills failed: ${skills.message}`);
    return;
  }
  if (skills.canonicalFile) {
    writeLine(
      stdout,
      skills.dryRun
        ? `Skills (dry run): would install ${skills.canonicalFile}`
        : `Skills: installed ${skills.canonicalFile}`,
    );
  }
  for (const link of skills.links ?? []) {
    if (link.action === "skipped") {
      writeLine(stderr, `warning: ${link.warning}`);
      continue;
    }
    const verb = link.action === "would-symlink"
      ? "would symlink"
      : link.action === "unchanged"
        ? "already linked"
        : link.action;
    writeLine(stdout, `  ${verb} ${link.path} -> ${link.target}`);
  }
}

function printRemovedSkillsHuman(skills, stdout, stderr) {
  if (!skills || skills.skipped) return;
  if (!skills.ok) {
    writeLine(stderr, `Skills cleanup failed: ${skills.message}`);
    return;
  }
  const visibleLinks = (skills.links ?? []).filter((link) => link.action !== "skipped");
  const skippedLinks = (skills.links ?? []).filter((link) => link.action === "skipped");
  for (const link of skippedLinks) writeLine(stderr, `warning: ${link.warning}`);
  if (visibleLinks.length === 0 && skills.canonicalAction !== "removed" && skills.canonicalAction !== "would-remove") {
    return;
  }
  writeLine(stdout, "Skills:");
  for (const link of visibleLinks) {
    const verb = link.action === "would-remove" ? "would remove symlink" : "removed symlink";
    writeLine(stdout, `  ${verb} ${link.path}`);
  }
  if (skills.canonicalAction === "removed" || skills.canonicalAction === "would-remove") {
    const verb = skills.canonicalAction === "would-remove" ? "would remove" : "removed";
    writeLine(stdout, `  ${verb} ${skills.canonicalDir}`);
  }
}

function printRemoveHuman({ summary, stdout, stderr }) {
  writeLine(
    stdout,
    summary.dryRun
      ? "Dry run: no uninstall commands were executed."
      : `Removed Orrery Integrations for ${summary.removed.length} Harness(es):`,
  );
  writeLine(stdout, "");
  for (const result of summary.results) {
    const label = result.manual ? "manual" : result.ok ? "ok" : "failed";
    writeLine(stdout, `[${label}] ${result.id}${result.message ? ` — ${result.message}` : ""}`);
    for (const command of result.commands ?? []) {
      writeLine(stdout, `  ${summary.dryRun ? "would run" : "ran"}: ${command.display}`);
    }
    for (const step of result.steps ?? []) writeLine(stdout, `  - ${step}`);
  }
  printRemovedSkillsHuman(summary.skills, stdout, stderr);
  writeLine(stdout, "");
  writeLine(stdout, "Credentials in config.json were left unchanged.");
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
  printSkillsHuman(summary.skills, stdout, stderr);
  writeLine(stdout, "");
  printVerificationHuman(summary.verification, stdout, stderr);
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

  const interactive = overrides.ui != null || (stdin.isTTY === true && stdout.isTTY === true);

  if (options.command === "set-url" || options.command === "config") {
    const hasUpdateFlags = options.url !== null || hasKeySource(options);
    if (options.command === "config" && !hasUpdateFlags) {
      if (interactive && !options.json) {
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
        return summary.ok ? 0 : 1;
      }
      if (options.json) {
        stdout.write(`${JSON.stringify(listPayload(detections, status), null, 2)}\n`);
      } else {
        printListHuman(detections, status, stdout);
      }
      return 0;
    }
    try {
      return await handleConfigUpdate({
        command: options.command,
        options,
        status,
        env,
        platform,
        stdin,
        stdout,
        stderr,
        fs,
        overrides,
      });
    } catch (error) {
      writeLine(stderr, `error: ${redact(error?.message ?? "Credential update failed.")}`);
      return 2;
    }
  }

  const detectedIds = detections.filter((entry) => entry.detected).map((entry) => entry.id);
  const selected = options.harnesses.length > 0
    ? options.harnesses
    : options.allDetected
      ? detectedIds
      : [];

  if (options.command === "remove") {
    if (selected.length === 0 && !options.allDetected) {
      if (!interactive) {
        writeLine(
          stderr,
          "error: No Harness specified to remove. Pass Harness IDs (for example: "
            + "orrery-integrations remove hermes codex), --harness <list>, or --all-detected.",
        );
        return 2;
      }
      if (options.json) {
        writeLine(
          stderr,
          "error: --json requires explicit Harness IDs, --harness, or --all-detected; "
            + "interactive prompts cannot emit clean JSON.",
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
      return summary.ok ? 0 : 1;
    }
    if (selected.length === 0) {
      writeLine(stderr, "error: No Harness was detected on PATH. Pass Harness IDs explicitly.");
      return 2;
    }
    const results = await uninstallHarnesses({
      selected,
      context,
      dryRun: options.dryRun,
      onResult: (result, harness) => {
        if (!result.ok) {
          writeLine(stderr, `error: ${harness?.name ?? result.id}: ${result.message}`);
        }
      },
    });
    const removedIds = results.filter((result) => result.ok).map((result) => result.id);
    let skills;
    try {
      skills = await (overrides.removeSkills ?? removeSkills)({
        harnesses: removedIds,
        env,
        platform,
        dryRun: options.dryRun,
        fs,
      });
    } catch (error) {
      skills = {
        ok: false,
        skipped: false,
        dryRun: options.dryRun,
        message: redact(error?.message ?? "Skill cleanup failed."),
        links: [],
        warnings: [],
      };
    }
    const failures = results.filter((result) => !result.ok);
    const summary = {
      ok: failures.length === 0 && skills.ok,
      command: "remove",
      version: VERSION,
      dryRun: options.dryRun,
      selected,
      removed: removedIds,
      results: results.map((result) => {
        const { plan, ...rest } = result;
        return { ...rest, plan };
      }),
      skills,
    };
    if (options.json) {
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      printRemoveHuman({ summary, stdout, stderr });
    }
    return summary.ok ? 0 : 1;
  }

  if (selected.length === 0 && options.harnesses.length === 0 && !options.allDetected) {
    if (!interactive) {
      writeLine(
        stderr,
        "error: No Harness selected and no TTY is available. "
          + "Pass --harness <list> or --all-detected, or run in a terminal.",
      );
      return 2;
    }
    if (options.json) {
      writeLine(
        stderr,
        "error: --json requires --list, --harness, or --all-detected; "
          + "interactive prompts cannot emit clean JSON.",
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

  const results = await installHarnesses({
    selected,
    context,
    dryRun: options.dryRun,
    onResult: (result, harness) => {
      if (!result.ok) {
        writeLine(stderr, `error: ${harness?.name ?? result.id}: ${result.message}`);
      }
    },
  });

  const installedIds = results.filter((result) => result.ok).map((result) => result.id);
  let skills;
  try {
    skills = await (overrides.installSkills ?? installSkills)({
      harnesses: installedIds,
      env,
      platform,
      dryRun: options.dryRun,
      fs,
    });
  } catch (error) {
    skills = {
      ok: false,
      skipped: false,
      dryRun: options.dryRun,
      message: redact(error?.message ?? "Skill installation failed."),
      links: [],
      writes: [],
      warnings: [],
    };
  }

  const verification = await verifyResult({
    options,
    credentials: prepared.credentials,
    overrides,
  });

  const failures = results.filter((result) => !result.ok);
  const summary = {
    ok: failures.length === 0 && skills.ok && (verification.ok || verification.skipped === true),
    version: VERSION,
    dryRun: options.dryRun,
    selected,
    installed: installedIds,
    results: results.map((result) => {
      const { plan, ...rest } = result;
      return { ...rest, plan };
    }),
    skills,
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
