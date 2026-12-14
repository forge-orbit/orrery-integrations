// Interactive installer TUI.
//
// `@clack/prompts` is loaded lazily and only for a real interactive TTY. That
// keeps the package's zero-install test suite and non-interactive CLI usable
// with no `node_modules`; a minimal `node:readline/promises` adapter is the
// fallback. Tests inject a small normalized UI object, so no prompt library is
// ever required at test time.
import { createInterface } from "node:readline/promises";
import { parseBaseUrl, resolveCredentials, trimmed } from "./shared/credentials.mjs";
import { redact } from "./shared/hook-runtime.mjs";
import {
  diskCredentialEnvironment,
  inspectExistingCredentials,
  writeConfigCredentials,
} from "./credentials-store.mjs";
import { hasKeySource, readKeyFile, readKeyInput } from "./credential-flags.mjs";
import {
  detectAllHarnesses,
  getHarness,
  installHarnesses,
  uninstallHarnesses,
} from "./harnesses.mjs";
import { installSkills, removeSkills } from "./skills-store.mjs";
import { verifyMcpConnectivity } from "./verify-mcp.mjs";

/** Sentinel returned by the readline fallback when the user cancels. */
export const CANCEL = Symbol("orrery-installer-cancel");

function createClackUi(clack) {
  return {
    intro: (message) => clack.intro(message),
    outro: (message) => clack.outro(message),
    note: (message, title) => clack.note(message, title),
    log: {
      info: (message) => clack.log.info(message),
      warn: (message) => clack.log.warn(message),
      error: (message) => clack.log.error(message),
      success: (message) => clack.log.success(message),
    },
    async select({ message, options }) {
      return clack.select({
        message,
        options: options.map((option) => ({
          value: option.value,
          label: option.label,
          hint: option.hint,
        })),
      });
    },
    async selectHarnesses({ message, options, initialValues }) {
      return clack.multiselect({
        message,
        options: options.map((option) => ({
          value: option.value,
          label: option.label,
          hint: option.hint,
        })),
        initialValues,
        required: true,
      });
    },
    async text({ message, placeholder, initialValue, validate }) {
      return clack.text({ message, placeholder, initialValue, validate });
    },
    async password({ message, validate }) {
      return clack.password({ message, validate });
    },
    async confirm({ message, initialValue }) {
      return clack.confirm({ message, initialValue });
    },
    spinner() {
      return clack.spinner();
    },
    isCancel: (value) => clack.isCancel(value),
    cancel: (message) => clack.cancel(message),
    close() {},
  };
}

/**
 * Read one masked line from a raw TTY. Returns CANCEL on Ctrl+C, Ctrl+D with
 * no input, or a stream error. The caller pauses readline first so its own data
 * listener cannot echo the characters.
 */
function readMaskedLine({ input, output, prompt }) {
  output.write(prompt);
  return new Promise((resolve) => {
    let value = "";
    const wasRaw = input.isRaw === true;
    const cleanup = () => {
      input.off("data", onData);
      input.off("error", onError);
      input.setRawMode(wasRaw);
      input.pause();
      output.write("\n");
    };
    const finish = (result) => {
      cleanup();
      resolve(result);
    };
    const onError = () => finish(CANCEL);
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === "\u0003") {
          finish(CANCEL);
          return;
        }
        if (character === "\u0004") {
          finish(value === "" ? CANCEL : value);
          return;
        }
        if (character === "\r" || character === "\n") {
          finish(value);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          if (value !== "") {
            value = value.slice(0, -1);
            output.write("\b \b");
          }
          continue;
        }
        if (character >= " ") {
          value += character;
          output.write("*");
        }
      }
    };
    input.setRawMode(true);
    input.setEncoding("utf8");
    input.resume();
    input.on("data", onData);
    input.on("error", onError);
  });
}

function createReadlineUi({ input, output }) {
  const readline = createInterface({ input, output });
  const write = (message) => output.write(`${message}\n`);
  let inputClosed = false;
  readline.on("close", () => {
    inputClosed = true;
  });
  readline.on("SIGINT", () => readline.close());
  return {
    intro: (message) => write(message),
    outro: (message) => write(message),
    note: (message, title) => write(title ? `${title}\n${message}` : message),
    log: {
      info: (message) => write(message),
      warn: (message) => write(`warning: ${message}`),
      error: (message) => write(`error: ${message}`),
      success: (message) => write(`ok: ${message}`),
    },
    async select({ message, options }) {
      write(message);
      options.forEach((option, index) => {
        const hint = option.hint ? ` — ${option.hint}` : "";
        write(`  ${index + 1}. ${option.label}${hint}`);
      });
      for (;;) {
        const answer = (await readline.question("Enter a number [1]: ")).trim();
        if (answer.toLowerCase() === "q" || answer.toLowerCase() === "cancel") return CANCEL;
        if (answer === "") return options[0]?.value ?? CANCEL;
        const index = Number.parseInt(answer, 10);
        const option = options[index - 1];
        if (option) return option.value;
        write(`Enter a number between 1 and ${options.length}.`);
      }
    },
    async selectHarnesses({ message, options, initialValues = [] }) {
      write(message);
      options.forEach((option, index) => {
        const selected = initialValues.includes(option.value) ? " (detected)" : "";
        const hint = option.hint ? ` — ${option.hint}` : "";
        write(`  ${index + 1}. ${option.label}${selected}${hint}`);
      });
      const answer = (await readline.question(
        `Enter numbers separated by commas [default: ${initialValues.join(", ") || "none"}]: `,
      )).trim();
      if (answer.toLowerCase() === "q" || answer.toLowerCase() === "cancel") return CANCEL;
      if (answer === "") return [...initialValues];
      const selected = [];
      for (const part of answer.split(",")) {
        const index = Number.parseInt(part.trim(), 10);
        const option = options[index - 1];
        if (option && !selected.includes(option.value)) selected.push(option.value);
      }
      return selected;
    },
    async text({ message, placeholder, initialValue = "", validate }) {
      for (;;) {
        const suffix = initialValue !== "" ? ` [${initialValue}]` : placeholder ? ` (${placeholder})` : "";
        const answer = (await readline.question(`${message}${suffix}: `)).trim();
        const value = answer === "" ? initialValue : answer;
        const error = validate?.(value);
        if (!error) return value;
        write(error);
      }
    },
    async password({ message, validate }) {
      for (;;) {
        if (input.isTTY && typeof input.setRawMode === "function") {
          readline.pause();
          const value = await readMaskedLine({
            input,
            output,
            prompt: `${message}: `,
          });
          readline.resume();
          if (value === CANCEL) return CANCEL;
          const text = value.trim();
          const error = validate?.(text);
          if (!error) return text;
          write(error);
          continue;
        }
        try {
          if (inputClosed) return CANCEL;
          const value = (await readline.question(`${message}: `)).trim();
          if (inputClosed) return CANCEL;
          const error = validate?.(value);
          if (!error) return value;
          write(error);
        } catch (error) {
          if (error?.name === "AbortError" || error?.code === "ABORT_ERR") return CANCEL;
          throw error;
        }
      }
    },
    async confirm({ message, initialValue = true }) {
      for (;;) {
        const answer = (await readline.question(
          `${message} ${initialValue ? "[Y/n]" : "[y/N]"}: `,
        )).trim().toLowerCase();
        if (answer === "") return initialValue;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
        write("Enter y or n.");
      }
    },
    spinner() {
      let running = false;
      return {
        start(message) {
          running = true;
          write(message);
        },
        stop(message) {
          running = false;
          if (message) write(message);
        },
        message(message) {
          if (running) write(message);
        },
      };
    },
    isCancel: (value) => value === CANCEL,
    cancel: (message) => write(message),
    close() {
      readline.close();
    },
  };
}

/**
 * Load `@clack/prompts` lazily. In a zero-install checkout or a non-TTY run it
 * falls back to `node:readline/promises` without throwing.
 */
export async function createPromptUi({ input = process.stdin, output = process.stdout } = {}) {
  if (input.isTTY && output.isTTY) {
    try {
      const clack = await import("@clack/prompts");
      return createClackUi(clack);
    } catch {
      // Fall through to the zero-dependency adapter.
    }
  }
  return createReadlineUi({ input, output });
}

function cancelled(ui, reason) {
  ui.cancel(reason);
  return {
    ok: false,
    cancelled: true,
    selected: [],
    results: [],
    credentials: null,
    credentialWrite: null,
    verification: null,
    warning: null,
  };
}

async function diskCredentials(configPath, env, platform) {
  return resolveCredentials({
    env: diskCredentialEnvironment(configPath, env),
    platform,
  });
}

function validateUrl(value) {
  return parseBaseUrl(value) === null
    ? "Enter an HTTP(S) URL with no userinfo, query, or fragment."
    : undefined;
}

function validateKey(value) {
  return trimmed(value) === null ? "The API key cannot be empty." : undefined;
}

function describePlan(plan) {
  if (plan.mode === "manual") return plan.steps.map((step) => `- ${step}`).join("\n");
  if (plan.mode === "error") return plan.message;
  return plan.commands.map((planned) => `$ ${planned.display}`).join("\n");
}

async function runInteractiveRemove({
  activeUi,
  context,
  detections,
  detectedIds,
  options,
  status,
  env,
  platform,
  removeSkillsImpl,
}) {
  const chosen = await activeUi.selectHarnesses({
    message: "Which Harnesses should have the Orrery Integration removed?",
    options: detections.map((entry) => ({
      value: entry.id,
      label: entry.name,
      hint: entry.detected ? "detected" : "not detected",
    })),
    initialValues: [],
  });
  if (activeUi.isCancel(chosen)) return cancelled(activeUi, "Removal cancelled.");
  const selectedIds = Array.isArray(chosen)
    ? chosen.filter((id) => typeof id === "string" && getHarness(id) !== null)
    : [];
  if (selectedIds.length === 0) {
    activeUi.note("No Harness was selected, so nothing was removed.", "Nothing to do");
    activeUi.outro("Orrery Integrations finished without changes.");
    return {
      ok: true,
      cancelled: false,
      action: "remove",
      selected: [],
      results: [],
      credentials: null,
      credentialWrite: null,
      verification: null,
      warning: status.warning,
    };
  }
  if (!options.yes) {
    const proceed = await activeUi.confirm({
      message: `Remove Orrery from ${selectedIds.join(", ")}?`,
      initialValue: false,
    });
    if (activeUi.isCancel(proceed) || !proceed) return cancelled(activeUi, "Removal cancelled.");
  }

  let spinner = null;
  const results = await uninstallHarnesses({
    selected: selectedIds,
    context,
    dryRun: options.dryRun,
    onStart: options.dryRun
      ? null
      : (harness) => {
        spinner = activeUi.spinner();
        spinner.start(`Removing ${harness.name}...`);
      },
    onResult: (result, harness) => {
      const name = harness?.name ?? result.id;
      if (options.dryRun) {
        if (result.plan) activeUi.note(redact(describePlan(result.plan)), `${name} dry run`);
        else if (!result.ok) activeUi.log.error(redact(`${name}: ${result.message}`));
        return;
      }
      spinner?.stop(result.ok ? `${name} removed.` : `${name} failed.`);
      spinner = null;
      if (!result.ok) {
        activeUi.log.error(redact(`${name}: ${result.message}`));
        return;
      }
      if (result.manual && result.steps.length > 0) {
        activeUi.note(redact(result.steps.map((step) => `- ${step}`).join("\n")), `${name} manual steps`);
      }
    },
  });
  const removedIds = results.filter((result) => result.ok).map((result) => result.id);
  let skills;
  try {
    skills = await removeSkillsImpl({
      harnesses: removedIds,
      env,
      platform,
      dryRun: options.dryRun === true,
    });
  } catch (error) {
    skills = {
      ok: false,
      skipped: false,
      dryRun: options.dryRun === true,
      message: redact(error?.message ?? "Skill cleanup failed."),
      links: [],
      warnings: [],
    };
  }
  if (!skills.skipped) {
    if (!skills.ok) activeUi.log.error(redact(skills.message));
    else {
      for (const warning of skills.warnings ?? []) activeUi.log.warn(redact(warning));
    }
  }
  const failures = results.filter((result) => !result.ok);
  const ok = failures.length === 0 && skills.ok;
  activeUi.log.info("Credentials in config.json were left unchanged.");
  activeUi.outro(
    ok
      ? `Removed Orrery from ${results.length} Harness(es).`
      : `Finished with ${failures.length} failed removal(s).`,
  );
  return {
    ok,
    cancelled: false,
    action: "remove",
    selected: selectedIds,
    results,
    skills,
    credentials: null,
    credentialWrite: null,
    verification: null,
    warning: status.warning,
  };
}

async function runInteractiveConfig({
  activeUi,
  options,
  status,
  env,
  platform,
  targetConfigFile,
  verify,
  writeCredentials,
  verifyConnectivity,
}) {
  const urlAnswer = await activeUi.text({
    message: "Orrery server URL",
    placeholder: "https://orrery.example.com",
    initialValue: options.url ?? status.config.url ?? trimmed(env.ORRERY_URL) ?? "",
    validate: validateUrl,
  });
  if (activeUi.isCancel(urlAnswer)) return cancelled(activeUi, "Configuration cancelled.");

  const hasExistingKey = status.config.valid && status.config.keyReadable && Boolean(status.config.keyFile);
  let key = null;
  let keyFile = options.keyFile ?? (hasExistingKey ? status.config.keyFile : null);
  let rotateKey = !hasExistingKey;
  if (hasExistingKey) {
    const keepKey = await activeUi.confirm({
      message: `Keep existing API key file (${status.config.keyFile})?`,
      initialValue: true,
    });
    if (activeUi.isCancel(keepKey)) return cancelled(activeUi, "Configuration cancelled.");
    rotateKey = !keepKey;
  }
  if (rotateKey) {
    const keyAnswer = await activeUi.password({
      message: "Workspace-scoped agent API key (orr_ak_...); input stays hidden",
      validate: validateKey,
    });
    if (activeUi.isCancel(keyAnswer)) return cancelled(activeUi, "Configuration cancelled.");
    key = keyAnswer;
    keyFile = options.keyFile ?? null;
  }

  if (!options.yes) {
    const proceed = await activeUi.confirm({
      message: `Save Orrery URL ${urlAnswer}${rotateKey ? " and new API key" : ""}?`,
      initialValue: true,
    });
    if (activeUi.isCancel(proceed) || !proceed) return cancelled(activeUi, "Configuration cancelled.");
  }

  let credentialWrite;
  let credentials;
  try {
    credentialWrite = await writeCredentials({
      url: urlAnswer,
      key,
      keyFile,
      configPath: targetConfigFile,
      platform,
      env,
      dryRun: options.dryRun === true,
    });
    const resolvedKey = key ?? await readKeyFile(credentialWrite.keyFile);
    credentials = { url: credentialWrite.url, key: resolvedKey };
  } catch (error) {
    activeUi.log.error(redact(error?.message ?? "Could not write the Orrery credentials."));
    return cancelled(activeUi, "Configuration cancelled.");
  }

  let verification = null;
  if (options.dryRun) {
    activeUi.log.info("Dry run: /mcp verification was skipped.");
  } else if (verify && options.verify !== false) {
    const spinner = activeUi.spinner();
    spinner.start("Verifying Orrery /mcp connectivity...");
    try {
      verification = await verifyConnectivity({ credentials });
    } catch (error) {
      verification = { ok: false, message: redact(error?.message ?? "Orrery /mcp verification failed.") };
    }
    spinner.stop(verification.ok ? "Orrery /mcp verified." : "Orrery /mcp verification failed.");
    if (verification.ok) {
      activeUi.log.success(
        `Connected to Orrery /mcp (protocol ${verification.protocolVersion}, ${verification.toolCount} tools).`,
      );
    } else {
      activeUi.log.error(redact(verification.message));
    }
  }
  const ok = verification === null || verification.ok;
  activeUi.outro(ok ? `Saved Orrery config for ${credentialWrite.url}.` : "Saved config, but /mcp verification failed.");
  return {
    ok,
    cancelled: false,
    action: "config",
    selected: [],
    results: [],
    credentials: { url: credentialWrite.url, source: "config" },
    credentialWrite: {
      configPath: credentialWrite.configPath,
      keyFile: credentialWrite.keyFile,
      url: credentialWrite.url,
      dryRun: credentialWrite.dryRun,
      writes: credentialWrite.writes,
    },
    verification,
    warning: status.warning,
  };
}

async function runInteractiveStatus({
  activeUi,
  detections,
  status,
  env,
  platform,
  verify,
  verifyConnectivity,
}) {
  const harnessLines = detections.map(
    (entry) => `[${entry.detected ? "x" : " "}] ${entry.name} (${entry.id}) — ${entry.detail}`,
  );
  activeUi.note(harnessLines.join("\n"), "Detected Harnesses");
  const cfgLine = status.config.valid
    ? `${status.config.path} → ${status.config.url} (${status.config.keyReadable ? "key readable" : "key unreadable"})`
    : status.config.exists
      ? `${status.config.path} (invalid: ${status.config.message})`
      : `${status.config.path ?? "default"} (missing)`;
  activeUi.note(
    `config.json: ${cfgLine}\nenvironment: ${status.envActive ? status.activeVariables.join(", ") : "none"}`,
    "Credential Source",
  );

  let verification = null;
  if (verify) {
    let credentials = null;
    try {
      credentials = status.envActive
        ? await resolveCredentials({ env, platform })
        : status.config.valid && status.config.keyReadable
          ? await diskCredentials(status.config.path, env, platform)
          : null;
    } catch (error) {
      activeUi.log.error(redact(error?.message ?? "Could not load credentials."));
    }
    if (credentials !== null) {
      const spinner = activeUi.spinner();
      spinner.start("Verifying Orrery /mcp connectivity...");
      try {
        verification = await verifyConnectivity({ credentials });
      } catch (error) {
        verification = { ok: false, message: redact(error?.message ?? "Orrery /mcp verification failed.") };
      }
      spinner.stop(verification.ok ? "Orrery /mcp verified." : "Orrery /mcp verification failed.");
      if (verification.ok) {
        activeUi.log.success(
          `Connected to Orrery /mcp (protocol ${verification.protocolVersion}, ${verification.toolCount} tools).`,
        );
      } else {
        activeUi.log.error(redact(verification.message));
      }
    }
  }
  const ok = verification === null || verification.ok;
  activeUi.outro("Status check complete.");
  return {
    ok,
    cancelled: false,
    action: "status",
    selected: [],
    results: [],
    credentials: status.config.url ? { url: status.config.url, source: status.envActive ? "env" : "config" } : null,
    credentialWrite: null,
    verification,
    warning: status.warning,
  };
}

/**
 * Run the interactive installer against a normalized UI adapter.
 *
 * @param {object} options
 * @param {object} options.context `createHarnessContext()` result.
 * @param {object} [options.options] parsed CLI options (`dryRun`, `source`, `verify`).
 * @param {object} [options.ui] normalized prompt adapter; inject for tests.
 * @param {object} [options.env]
 * @param {string} [options.platform]
 * @param {string | null} [options.configFile]
 * @param {boolean} [options.verify]
 * @param {object} [options.input] TTY input for the fallback adapter.
 * @param {object} [options.output] TTY output for the fallback adapter.
 */
export async function runInteractiveInstaller({
  context,
  options = {},
  ui = null,
  env = process.env,
  platform = process.platform,
  configFile = null,
  verify = true,
  input = process.stdin,
  output = process.stdout,
  inspect = inspectExistingCredentials,
  writeCredentials = writeConfigCredentials,
  verifyConnectivity = verifyMcpConnectivity,
  installSkillsImpl = installSkills,
  removeSkillsImpl = removeSkills,
} = {}) {
  const activeUi = ui ?? await createPromptUi({ input, output });
  const targetConfigFile = configFile ?? options.configFile ?? null;
  try {
    activeUi.intro("Orrery Integrations installer");
    const status = await inspect({ env, platform, configFile: targetConfigFile });
    if (status.warning) activeUi.log.warn(status.warning);

    const detections = await detectAllHarnesses(context);
    const detectedIds = detections.filter((entry) => entry.detected).map((entry) => entry.id);

    let action = options.command ?? "install";
    const hasSuppliedCreds = options.url != null || hasKeySource(options);
    const alreadyConfigured = status.config.exists || status.envActive;
    if (
      options.command == null
      && !hasSuppliedCreds
      && alreadyConfigured
      && typeof activeUi.select === "function"
    ) {
      const picked = await activeUi.select({
        message: "What would you like to do?",
        options: [
          { value: "install", label: "Add / install Harnesses", hint: "install or update Integrations" },
          { value: "remove", label: "Remove / uninstall Harnesses", hint: "uninstall Integrations via native CLI" },
          {
            value: "config",
            label: "Change Orrery URL or API key",
            hint: status.config.url ? `current: ${status.config.url}` : "write config.json",
          },
          { value: "status", label: "Check status & verify /mcp", hint: "inspect detections and test connection" },
        ],
      });
      if (activeUi.isCancel(picked)) return cancelled(activeUi, "Cancelled.");
      action = picked;
    }

    if (action === "remove") {
      return await runInteractiveRemove({
        activeUi,
        context,
        detections,
        detectedIds,
        options,
        status,
        env,
        platform,
        removeSkillsImpl,
      });
    }
    if (action === "config") {
      return await runInteractiveConfig({
        activeUi,
        options,
        status,
        env,
        platform,
        targetConfigFile,
        verify,
        writeCredentials,
        verifyConnectivity,
      });
    }
    if (action === "status") {
      return await runInteractiveStatus({
        activeUi,
        detections,
        status,
        env,
        platform,
        verify,
        verifyConnectivity,
      });
    }

    const chosen = await activeUi.selectHarnesses({
      message: "Which Harnesses should receive the Orrery Integration?",
      options: detections.map((entry) => ({
        value: entry.id,
        label: entry.name,
        hint: entry.detected ? "detected" : "not detected",
      })),
      initialValues: detectedIds,
    });
    if (activeUi.isCancel(chosen)) return cancelled(activeUi, "Installation cancelled.");
    const selectedIds = Array.isArray(chosen)
      ? chosen.filter((id) => typeof id === "string" && getHarness(id) !== null)
      : [];
    if (selectedIds.length === 0) {
      activeUi.note("No Harness was selected, so nothing was installed.", "Nothing to do");
      activeUi.outro("Orrery Integrations installer finished without changes.");
      return {
        ok: true,
        cancelled: false,
        selected: [],
        results: [],
        credentials: null,
        credentialWrite: null,
        verification: null,
        warning: status.warning,
      };
    }

    let credentials = null;
    let credentialWrite = null;
    let pendingWrite = null;
    let credentialSource = null;
    const suppliedUrl = options.url ?? null;
    const suppliedKey = hasKeySource(options);

    if (suppliedUrl === null && suppliedKey === false) {
      const canReuse = status.config.exists && status.config.valid && status.config.keyReadable;
      if (status.envActive) {
        const useEnvironment = await activeUi.confirm({
          message: "Active ORRERY_* environment variables override config.json. Use them for this session?",
          initialValue: false,
        });
        if (activeUi.isCancel(useEnvironment)) return cancelled(activeUi, "Installation cancelled.");
        if (useEnvironment) {
          try {
            credentials = await resolveCredentials({ env, platform });
            credentialSource = "env";
          } catch (error) {
            activeUi.log.error(redact(error?.message ?? "The environment Credential Source is incomplete."));
            return cancelled(activeUi, "Installation cancelled.");
          }
        }
      } else if (canReuse) {
        const reuse = await activeUi.confirm({
          message: `Reuse the existing Orrery credentials in ${status.config.path}?`,
          initialValue: true,
        });
        if (activeUi.isCancel(reuse)) return cancelled(activeUi, "Installation cancelled.");
        if (reuse) {
          try {
            credentials = await diskCredentials(status.config.path, env, platform);
            credentialSource = "config";
          } catch (error) {
            activeUi.log.error(redact(error?.message ?? "Could not read the existing Orrery credentials."));
            return cancelled(activeUi, "Installation cancelled.");
          }
        }
      }
    }

    if (credentials === null) {
      let url = suppliedUrl;
      if (url === null) {
        if (suppliedKey && status.config.valid) {
          url = status.config.url;
        } else {
          const answer = await activeUi.text({
            message: "Orrery server URL",
            placeholder: "https://orrery.example.com",
            initialValue: status.config.url ?? trimmed(env.ORRERY_URL) ?? "",
            validate: validateUrl,
          });
          if (activeUi.isCancel(answer)) return cancelled(activeUi, "Installation cancelled.");
          url = answer;
        }
      }

      let key = null;
      if (suppliedKey) {
        try {
          key = (await readKeyInput({ options, env, stdin: input })).key;
        } catch (error) {
          activeUi.log.error(redact(error?.message ?? "Could not read the supplied API key."));
          return cancelled(activeUi, "Installation cancelled.");
        }
      } else {
        const answer = await activeUi.password({
          message: "Workspace-scoped agent API key (orr_ak_...); input stays hidden",
          validate: validateKey,
        });
        if (activeUi.isCancel(answer)) return cancelled(activeUi, "Installation cancelled.");
        key = answer;
      }
      pendingWrite = { url, key, keyFile: options.keyFile };
    }

    // Confirm before the first disk mutation: declining must leave config.json
    // and agent.key untouched.
    if (!options.yes) {
      const proceed = await activeUi.confirm({
        message: `Install Orrery into ${selectedIds.join(", ")}?`,
        initialValue: true,
      });
      if (activeUi.isCancel(proceed)) return cancelled(activeUi, "Installation cancelled.");
      if (!proceed) return cancelled(activeUi, "Installation cancelled.");
    }

    if (pendingWrite !== null) {
      try {
        credentialWrite = await writeCredentials({
          url: pendingWrite.url,
          key: pendingWrite.key,
          keyFile: pendingWrite.keyFile,
          configPath: targetConfigFile,
          platform,
          env,
          dryRun: options.dryRun === true,
        });
        const key = pendingWrite.key
          ?? await readKeyFile(credentialWrite.keyFile);
        credentials = { url: credentialWrite.url, key };
        credentialSource = "config";
      } catch (error) {
        activeUi.log.error(redact(error?.message ?? "Could not write the Orrery credentials."));
        return cancelled(activeUi, "Installation cancelled.");
      }
    }

    let spinner = null;
    const results = await installHarnesses({
      selected: selectedIds,
      context,
      dryRun: options.dryRun,
      onStart: options.dryRun
        ? null
        : (harness) => {
          spinner = activeUi.spinner();
          spinner.start(`Installing ${harness.name}...`);
        },
      onResult: (result, harness) => {
        const name = harness?.name ?? result.id;
        if (options.dryRun) {
          if (result.plan) activeUi.note(redact(describePlan(result.plan)), `${name} dry run`);
          else if (!result.ok) activeUi.log.error(redact(`${name}: ${result.message}`));
          return;
        }
        spinner?.stop(result.ok ? `${name} installed.` : `${name} failed.`);
        spinner = null;
        if (!result.ok) {
          activeUi.log.error(redact(`${name}: ${result.message}`));
          return;
        }
        if (result.manual) {
          const steps = [...result.steps, ...result.notes]
            .map((step) => `- ${step}`)
            .join("\n");
          activeUi.note(redact(steps), `${name} manual steps`);
        } else {
          activeUi.note(redact(result.notes.join("\n")), `${name} next steps`);
        }
      },
    });

    const installedIds = results.filter((result) => result.ok).map((result) => result.id);
    let skills;
    try {
      skills = await installSkillsImpl({
        harnesses: installedIds,
        env,
        platform,
        dryRun: options.dryRun === true,
      });
    } catch (error) {
      skills = {
        ok: false,
        skipped: false,
        dryRun: options.dryRun === true,
        message: redact(error?.message ?? "Skill installation failed."),
        links: [],
        writes: [],
        warnings: [],
      };
    }
    if (!skills.skipped) {
      if (!skills.ok) {
        activeUi.log.error(redact(skills.message));
      } else {
        const lines = [
          skills.dryRun
            ? `Would install ${skills.canonicalFile}`
            : `Installed ${skills.canonicalFile}`,
          ...(skills.links ?? [])
            .filter((link) => link.action !== "skipped")
            .map((link) => `${link.action === "would-symlink" ? "Would symlink" : "Symlinked"} ${link.path} -> ${link.target}`),
        ];
        activeUi.note(redact(lines.join("\n")), skills.dryRun ? "Skills dry run" : "Skills");
        for (const warning of skills.warnings ?? []) activeUi.log.warn(redact(warning));
      }
    }

    let verification = null;
    if (options.dryRun) {
      activeUi.log.info("Dry run: /mcp verification was skipped.");
    } else if (verify && options.verify !== false) {
      if (credentials === null) {
        activeUi.log.warn("Skipping /mcp verification because no complete credentials are available.");
      } else {
        const spinner = activeUi.spinner();
        spinner.start("Verifying Orrery /mcp connectivity...");
        try {
          verification = await verifyConnectivity({ credentials });
        } catch (error) {
          verification = {
            ok: false,
            message: redact(error?.message ?? "Orrery /mcp verification failed."),
          };
        }
        spinner.stop(verification.ok ? "Orrery /mcp verified." : "Orrery /mcp verification failed.");
        if (verification.ok) {
          activeUi.log.success(
            `Connected to Orrery /mcp (protocol ${verification.protocolVersion}, `
              + `${verification.toolCount} tools).`,
          );
        } else {
          activeUi.log.error(redact(verification.message));
        }
      }
    }

    const failures = results.filter((result) => !result.ok);
    const ok = failures.length === 0 && skills.ok && (verification === null || verification.ok);
    const credentialSummary = credentials === null
      ? null
      : {
        url: credentials.url instanceof URL ? credentials.url.href : credentials.url,
        source: credentialSource ?? (status.envActive ? "env" : "config"),
      };
    if (ok) {
      activeUi.outro(`Orrery installed for ${results.length} Harness(es).`);
    } else {
      activeUi.outro(
        `Finished with ${failures.length} failed Harness(es)`
          + `${verification !== null && !verification.ok ? " and a failed /mcp verification" : ""}.`,
      );
    }
    return {
      ok,
      cancelled: false,
      selected: selectedIds,
      results,
      skills,
      credentials: credentialSummary,
      credentialWrite: credentialWrite === null
        ? null
        : {
          configPath: credentialWrite.configPath,
          keyFile: credentialWrite.keyFile,
          url: credentialWrite.url,
          dryRun: credentialWrite.dryRun,
          writes: credentialWrite.writes,
        },
      verification,
      warning: status.warning,
    };
  } finally {
    activeUi.close?.();
  }
}
