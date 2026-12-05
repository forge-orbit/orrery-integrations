// Interactive installer TUI.
//
// `@clack/prompts` is loaded lazily and only for a real interactive TTY. That
// keeps the package's zero-install test suite and non-interactive CLI usable
// with no `node_modules`; a minimal `node:readline/promises` adapter is the
// fallback. Tests inject a small normalized UI object, so no prompt library is
// ever required at test time.
import { createInterface } from "node:readline/promises";
import { CREDENTIAL_ENV_VARS, parseBaseUrl, resolveCredentials, trimmed } from "./shared/credentials.mjs";
import { inspectExistingCredentials, writeConfigCredentials } from "./credentials-store.mjs";
import { detectAllHarnesses, getHarness } from "./harnesses.mjs";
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

function createReadlineUi({ input, output }) {
  const readline = createInterface({ input, output });
  const write = (message) => output.write(`${message}\n`);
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
      write("Note: the readline fallback cannot hide typed input.");
      for (;;) {
        const value = (await readline.question(`${message}: `)).trim();
        const error = validate?.(value);
        if (!error) return value;
        write(error);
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
  const diskEnv = { ...env };
  for (const name of CREDENTIAL_ENV_VARS) delete diskEnv[name];
  diskEnv.ORRERY_CONFIG_FILE = configPath;
  return resolveCredentials({ env: diskEnv, platform });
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
} = {}) {
  const activeUi = ui ?? await createPromptUi({ input, output });
  const targetConfigFile = configFile ?? options.configFile ?? null;
  try {
    activeUi.intro("Orrery Integrations installer");
    const status = await inspect({ env, platform, configFile: targetConfigFile });
    if (status.warning) activeUi.log.warn(status.warning);

    const detections = await detectAllHarnesses(context);
    const detectedIds = detections.filter((entry) => entry.detected).map((entry) => entry.id);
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
    const canReuse = status.config.exists && status.config.valid && status.config.keyReadable;

    if (canReuse && !status.envActive) {
      const reuse = await activeUi.confirm({
        message: `Reuse the existing Orrery credentials in ${status.config.path}?`,
        initialValue: true,
      });
      if (activeUi.isCancel(reuse)) return cancelled(activeUi, "Installation cancelled.");
      if (reuse) {
        try {
          credentials = await diskCredentials(status.config.path, env, platform);
        } catch (error) {
          activeUi.log.error(error?.message ?? "Could not read the existing Orrery credentials.");
          return cancelled(activeUi, "Installation cancelled.");
        }
      }
    }

    if (credentials === null && status.envActive) {
      const useEnvironment = await activeUi.confirm({
        message: "Active ORRERY_* environment variables override config.json. Use them for this session?",
        initialValue: false,
      });
      if (activeUi.isCancel(useEnvironment)) return cancelled(activeUi, "Installation cancelled.");
      if (useEnvironment) {
        try {
          credentials = await resolveCredentials({ env, platform });
        } catch (error) {
          activeUi.log.error(error?.message ?? "The environment Credential Source is incomplete.");
          return cancelled(activeUi, "Installation cancelled.");
        }
      }
    }

    if (credentials === null) {
      const url = await activeUi.text({
        message: "Orrery server URL",
        placeholder: "https://orrery.example.com",
        initialValue: status.config.url ?? trimmed(env.ORRERY_URL) ?? "",
        validate: validateUrl,
      });
      if (activeUi.isCancel(url)) return cancelled(activeUi, "Installation cancelled.");
      const key = await activeUi.password({
        message: "Workspace-scoped agent API key (orr_ak_...); input stays hidden",
        validate: validateKey,
      });
      if (activeUi.isCancel(key)) return cancelled(activeUi, "Installation cancelled.");
      try {
        credentialWrite = await writeCredentials({
          url,
          key,
          configPath: targetConfigFile,
          platform,
          env,
          dryRun: options.dryRun === true,
        });
        credentials = { url: credentialWrite.url, key: trimmed(key) };
      } catch (error) {
        activeUi.log.error(error?.message ?? "Could not write the Orrery credentials.");
        return cancelled(activeUi, "Installation cancelled.");
      }
    }

    if (!options.yes) {
      const proceed = await activeUi.confirm({
        message: `Install Orrery into ${selectedIds.join(", ")}?`,
        initialValue: true,
      });
      if (activeUi.isCancel(proceed)) return cancelled(activeUi, "Installation cancelled.");
      if (!proceed) return cancelled(activeUi, "Installation cancelled.");
    }

    const results = [];
    for (const id of selectedIds) {
      const harness = getHarness(id);
      if (harness === null) {
        results.push({ id, ok: false, manual: false, message: `Unknown Integration: ${id}` });
        activeUi.log.error(`Unknown Integration: ${id}`);
        continue;
      }

      if (options.dryRun) {
        let plan;
        try {
          plan = await harness.planInstall(context);
        } catch (error) {
          const message = error?.message ?? `${harness.name} could not be planned.`;
          results.push({ id, ok: false, manual: false, message });
          activeUi.log.error(`${harness.name}: ${message}`);
          continue;
        }
        results.push({
          id,
          ok: plan.mode !== "error",
          manual: plan.manual,
          dryRun: true,
          commands: plan.commands,
          steps: plan.steps,
          message: plan.summary,
        });
        activeUi.note(describePlan(plan), `${harness.name} dry run`);
        continue;
      }

      const spinner = activeUi.spinner();
      spinner.start(`Installing ${harness.name}...`);
      let result;
      try {
        result = await harness.install(context);
      } catch (error) {
        result = { ok: false, manual: false, message: error?.message ?? "Installation failed." };
      }
      spinner.stop(result.ok ? `${harness.name} installed.` : `${harness.name} failed.`);
      results.push({ id, ...result });
      if (!result.ok) {
        activeUi.log.error(`${harness.name}: ${result.message}`);
        continue;
      }
      if (result.manual) {
        activeUi.note(
          [...(result.steps ?? []), ...(await harness.postInstallNotes(context))].join("\n- ").replace(/^/, "- "),
          `${harness.name} manual steps`,
        );
      } else {
        activeUi.note((await harness.postInstallNotes(context)).join("\n"), `${harness.name} next steps`);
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
        verification = await verifyConnectivity({ credentials });
        spinner.stop(verification.ok ? "Orrery /mcp verified." : "Orrery /mcp verification failed.");
        if (verification.ok) {
          activeUi.log.success(
            `Connected to Orrery /mcp (protocol ${verification.protocolVersion}, `
              + `${verification.toolCount} tools).`,
          );
        } else {
          activeUi.log.error(verification.message);
        }
      }
    }

    const failures = results.filter((result) => !result.ok);
    const ok = failures.length === 0 && (verification === null || verification.ok);
    const credentialSummary = credentials === null
      ? null
      : {
        url: credentials.url instanceof URL ? credentials.url.href : credentials.url,
        source: credentialWrite ? "config" : status.envActive ? "env" : "config",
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
