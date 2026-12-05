// Harness adapter registry for the installer.
//
// Every one of the ten Integrations exposes the same shape:
// `{ id, name, kind, detect, planInstall, install, planUninstall, uninstall, postInstallNotes }`.
// Installation always delegates to the Harness's native CLI (or a clearly
// documented manual Marketplace step); the installer never edits a Harness's
// internal plugin or config files.
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { homeDirectory } from "./shared/credentials.mjs";
import { redact } from "./shared/hook-runtime.mjs";
import { HARNESS_IDS } from "./ids.mjs";

export { HARNESS_IDS };

const REPOSITORY = "forge-orbit/orrery-integrations";
const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function pathFor(platform) {
  return platform === "win32" ? win32 : posix;
}

function environmentValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** Locate an executable on PATH without invoking a shell. */
export async function findExecutable(name, {
  env = process.env,
  platform = process.platform,
  accessImpl = access,
} = {}) {
  const pathValue = environmentValue(env, "PATH");
  if (typeof pathValue !== "string" || pathValue.trim() === "") return null;
  const path = pathFor(platform);
  const extensions = platform === "win32"
    ? (environmentValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .filter(Boolean)
      .map((extension) => extension.toLowerCase())
    : [""];
  const hasExtension = platform === "win32" && /\.[A-Za-z0-9]+$/.test(name);
  const candidates = hasExtension
    ? [name]
    : [name, ...extensions.map((extension) => `${name}${extension}`)];
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory.trim() === "") continue;
    for (const candidate of candidates) {
      const absolute = path.join(directory, candidate);
      try {
        await accessImpl(absolute, constants.X_OK);
        return absolute;
      } catch {
        // Keep looking: a missing candidate is the normal case.
      }
    }
  }
  return null;
}

async function defaultDirectoryExists(directory) {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

function quoteArgument(value) {
  return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(value) ? value : JSON.stringify(value);
}

/** Render an argv array for human-readable dry-run output. */
export function formatCommand(command, args = []) {
  return [command, ...args].map(quoteArgument).join(" ");
}

function command(name, args = [], extra = {}) {
  return {
    command: name,
    args: [...args],
    display: formatCommand(name, args),
    ...extra,
  };
}

async function spawnCommand(plan, env) {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env ?? env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      // Keep only a bounded tail; the command may be chatty on failure.
      stderr = `${stderr}${chunk}`.slice(-800);
    });
    child.on("error", (error) => {
      if (error?.code === "ENOENT") {
        reject(new Error(`${plan.command} was not found on PATH.`));
        return;
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ code: 0 });
        return;
      }
      const detail = stderr.trim() === "" ? "" : `: ${redact(stderr.trim().split(/\r?\n/).at(-1))}`;
      reject(new Error(`${plan.display} exited with code ${code}${detail}`));
    });
  });
}

/** Resolve a staged bundle first, then the monorepo checkout. */
export async function resolveBundleDir(id, {
  packageRoot = DEFAULT_PACKAGE_ROOT,
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
  directoryExists = defaultDirectoryExists,
} = {}) {
  const path = pathFor(platform);
  const candidates = [
    path.join(packageRoot, "bundles", id),
    path.join(repoRoot, "harnesses", id),
  ];
  for (const candidate of candidates) {
    if (await directoryExists(candidate)) return candidate;
  }
  return null;
}

/**
 * Build the dependency-injected context every adapter receives.
 */
export function createHarnessContext({
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  packageRoot = DEFAULT_PACKAGE_ROOT,
  repoRoot = DEFAULT_REPO_ROOT,
  source = null,
  dryRun = false,
  run = null,
  which = null,
  directoryExists = null,
  version = null,
} = {}) {
  const context = {
    env,
    platform,
    cwd,
    packageRoot,
    repoRoot,
    source,
    dryRun,
    version,
    which: which ?? ((name) => findExecutable(name, { env, platform })),
    directoryExists: directoryExists ?? defaultDirectoryExists,
    run: run ?? ((plan) => spawnCommand(plan, env)),
  };
  context.bundleDir = (id) => resolveBundleDir(id, {
    packageRoot,
    repoRoot,
    platform,
    directoryExists: context.directoryExists,
  });
  context.effectiveSource = async (id) => {
    if (context.source !== null) return context.source;
    const bundle = await context.bundleDir(id);
    return bundle === null ? "remote" : "bundled";
  };
  return context;
}

async function detectBinaries(ctx, names) {
  const found = [];
  for (const name of names) {
    const location = await ctx.which(name);
    if (location !== null && location !== undefined) found.push({ name, path: location });
  }
  return found;
}

function binaryDetail(found, names) {
  if (found.length === 0) return `Not found on PATH (${names.join(" or ")}).`;
  return found.map((binary) => `${binary.name} at ${binary.path}`).join(", ");
}

async function commandsPlan({ id, source, commands, summary }) {
  return {
    id,
    mode: "commands",
    manual: false,
    source,
    commands,
    steps: [],
    summary,
  };
}

function manualPlan({ id, source, steps, summary }) {
  return {
    id,
    mode: "manual",
    manual: true,
    source,
    commands: [],
    steps: [...steps],
    summary,
  };
}

function errorPlan({ id, source, message }) {
  return {
    id,
    mode: "error",
    manual: false,
    source,
    commands: [],
    steps: [],
    message,
    summary: message,
  };
}

function missingBundle(id) {
  return `No bundled ${id} Integration was found. Run \`node scripts/package-release.mjs `
    + `--out packages/installer/bundles --bundles-only\` first, or use --source remote.`;
}

/** Execute (or describe) a plan. A failed command stops that Harness only. */
export async function installPlan(plan, ctx) {
  if (plan.mode === "error") {
    return {
      ok: false,
      manual: false,
      plan,
      commands: [],
      message: plan.message,
    };
  }
  if (plan.mode === "manual") {
    return {
      ok: true,
      manual: true,
      plan,
      commands: [],
      steps: plan.steps,
      message: plan.summary,
    };
  }

  const attempted = [];
  for (const planned of plan.commands) {
    if (ctx.dryRun) {
      attempted.push({ ...planned, executed: false });
      continue;
    }
    try {
      await ctx.run(planned);
      attempted.push({ ...planned, executed: true });
    } catch (error) {
      attempted.push({ ...planned, executed: true, failed: true });
      return {
        ok: false,
        manual: false,
        plan,
        commands: attempted,
        failedCommand: planned,
        message: redact(error?.message ?? `${planned.display} failed.`),
      };
    }
  }
  return {
    ok: true,
    manual: false,
    plan,
    commands: attempted,
    message: plan.summary,
  };
}

function summaryOfPlan(plan) {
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

/**
 * Execute a selection through the shared adapter loop. Each Harness is
 * independent: a plan or install failure is recorded in the results and never
 * aborts the remaining Harnesses.
 *
 * `onStart(harness, id)` and `onResult(result, harness)` let the CLI and TUI add
 * their own progress output without duplicating plan/install/notes handling.
 *
 * @returns {Promise<Array<{
 *   id: string, ok: boolean, manual: boolean, message: string | null,
 *   commands: object[], steps: string[], notes: string[],
 *   dryRun?: boolean, plan?: object,
 * }>>}
 */
async function runHarnessPlans({
  action,
  selected,
  context,
  dryRun = false,
  onStart = null,
  onResult = null,
}) {
  const results = [];
  for (const id of selected) {
    const harness = getHarness(id);
    if (harness === null) {
      const result = {
        id,
        ok: false,
        manual: false,
        message: `Unknown Integration: ${id}`,
        commands: [],
        steps: [],
        notes: [],
      };
      results.push(result);
      onResult?.(result, null);
      continue;
    }

    onStart?.(harness, id);
    if (dryRun) {
      let plan;
      try {
        plan = action === "uninstall"
          ? await harness.planUninstall(context)
          : await harness.planInstall(context);
      } catch (error) {
        const result = {
          id,
          ok: false,
          manual: false,
          message: redact(error?.message ?? `${harness.name} could not be planned.`),
          commands: [],
          steps: [],
          notes: [],
          dryRun: true,
        };
        results.push(result);
        onResult?.(result, harness);
        continue;
      }
      let notes = [];
      if (action === "install" && plan.mode !== "error") {
        try {
          notes = await harness.postInstallNotes(context);
        } catch {
          notes = [];
        }
      }
      const result = {
        id,
        ok: plan.mode !== "error",
        manual: plan.manual === true,
        message: plan.summary ?? null,
        commands: plan.commands ?? [],
        steps: plan.steps ?? [],
        notes,
        dryRun: true,
        plan: summaryOfPlan(plan),
      };
      results.push(result);
      onResult?.(result, harness);
      continue;
    }

    let outcome;
    try {
      outcome = action === "uninstall"
        ? await harness.uninstall(context)
        : await harness.install(context);
    } catch (error) {
      outcome = {
        ok: false,
        manual: false,
        message: redact(error?.message ?? `${harness.name} failed.`),
      };
    }
    let notes = [];
    if (action === "install" && outcome.ok) {
      try {
        notes = await harness.postInstallNotes(context);
      } catch {
        notes = [];
      }
    }
    const result = {
      id,
      ok: outcome.ok === true,
      manual: outcome.manual === true,
      message: outcome.message ?? null,
      commands: outcome.commands ?? [],
      steps: outcome.steps ?? [],
      notes,
    };
    results.push(result);
    onResult?.(result, harness);
  }
  return results;
}

export async function installHarnesses(params = {}) {
  return runHarnessPlans({ action: "install", ...params });
}

export async function uninstallHarnesses(params = {}) {
  return runHarnessPlans({ action: "uninstall", ...params });
}

function defineHarness(spec) {
  const harness = {
    ...spec,
    async install(ctx) {
      return installPlan(await harness.planInstall(ctx), ctx);
    },
    async uninstall(ctx) {
      return installPlan(await harness.planUninstall(ctx), ctx);
    },
  };
  return Object.freeze(harness);
}

const claudeCode = defineHarness({
  id: "claude-code",
  name: "Claude Code",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["claude"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["claude"]), binaries: found };
  },
  async planInstall() {
    return commandsPlan({
      id: "claude-code",
      source: "native",
      commands: [
        command("claude", ["plugin", "marketplace", "add", REPOSITORY]),
        command("claude", ["plugin", "install", "orrery@forge-orbit"]),
      ],
      summary: "Install the Orrery Integration from the forge-orbit marketplace in Claude Code.",
    });
  },
  async planUninstall() {
    return commandsPlan({
      id: "claude-code",
      source: "native",
      commands: [command("claude", ["plugin", "uninstall", "orrery@forge-orbit"])],
      summary: "Uninstall the Orrery Integration from Claude Code.",
    });
  },
  async postInstallNotes() {
    return [
      "Restart Claude Code so the Orrery hooks and MCP server load.",
      "If Claude Code prompts to trust the Orrery lifecycle hooks, review and allow them.",
    ];
  },
});

const codex = defineHarness({
  id: "codex",
  name: "Codex CLI",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["codex"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["codex"]), binaries: found };
  },
  async planInstall() {
    return commandsPlan({
      id: "codex",
      source: "native",
      commands: [
        command("codex", ["plugin", "marketplace", "add", REPOSITORY]),
        command("codex", ["plugin", "add", "orrery@forge-orbit"]),
      ],
      summary: "Install the Orrery Integration from this repository's Codex marketplace.",
    });
  },
  async planUninstall() {
    return commandsPlan({
      id: "codex",
      source: "native",
      commands: [command("codex", ["plugin", "remove", "orrery@forge-orbit"])],
      summary: "Remove the Orrery Integration from Codex CLI.",
    });
  },
  async postInstallNotes() {
    return [
      "Open /hooks in Codex to review and trust the Orrery lifecycle hooks.",
      "Restart Codex after installing so the plugin's MCP server loads.",
    ];
  },
});

const cursor = defineHarness({
  id: "cursor",
  name: "Cursor",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["cursor", "grok"]);
    const home = homeDirectory(ctx.env, ctx.platform);
    const cursorDirectory = home === null ? null : pathFor(ctx.platform).join(home, ".cursor");
    const hasDirectory = cursorDirectory === null
      ? false
      : await ctx.directoryExists(cursorDirectory);
    const details = [binaryDetail(found, ["cursor", "grok"])];
    if (hasDirectory) details.push(`found ${cursorDirectory}`);
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      detected: found.length > 0 || hasDirectory,
      detail: details.join("; "),
      binaries: found,
    };
  },
  async planInstall() {
    return manualPlan({
      id: "cursor",
      source: "native",
      steps: [
        "Open Cursor → Customize → Plugins (or the Grok Build Marketplace).",
        `Add the marketplace \`${REPOSITORY}\`.`,
        "Install `orrery@forge-orbit`.",
        "Review and trust the plugin's lifecycle hooks when Cursor prompts.",
      ],
      summary: "Finish the Orrery Integration install from Cursor's Marketplace UI.",
    });
  },
  async planUninstall() {
    return manualPlan({
      id: "cursor",
      source: "native",
      steps: [
        "Open Cursor → Customize → Plugins.",
        "Select `orrery@forge-orbit` and click Uninstall.",
      ],
      summary: "Uninstall the Orrery Integration from Cursor's Plugins UI.",
    });
  },
  async postInstallNotes() {
    return [
      "Cursor has no supported non-interactive plugin install, so finish the Marketplace steps above.",
      "The config.json Credential Source is recommended for the Cursor desktop app.",
    ];
  },
});

const devin = defineHarness({
  id: "devin",
  name: "Devin CLI & Desktop",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["devin"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["devin"]), binaries: found };
  },
  async planInstall(ctx) {
    const source = await ctx.effectiveSource("devin");
    if (source === "bundled") {
      const bundle = await ctx.bundleDir("devin");
      if (bundle === null) {
        return errorPlan({ id: "devin", source, message: missingBundle("devin") });
      }
      return commandsPlan({
        id: "devin",
        source,
        commands: [command("devin", ["plugins", "install", "--local", bundle])],
        summary: "Link the local Orrery Integration bundle into Devin.",
      });
    }
    return commandsPlan({
      id: "devin",
      source,
      commands: [command("devin", ["plugins", "install", `${REPOSITORY}#harnesses/devin`])],
      summary: "Install the Orrery Devin Integration from this repository.",
    });
  },
  async planUninstall() {
    return commandsPlan({
      id: "devin",
      source: "native",
      commands: [command("devin", ["plugins", "remove", "orrery", "--yes"])],
      summary: "Remove the Orrery Integration from Devin.",
    });
  },
  async postInstallNotes() {
    return [
      "Allowlist `mcp__orrery__*` in Devin's permissions so Orrery tools do not prompt on every call.",
      "Run /hooks in Devin to review and trust the Orrery lifecycle hooks.",
    ];
  },
});

const devinCloud = defineHarness({
  id: "devin-cloud",
  name: "Devin Cloud",
  kind: "cloud",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["devin"]);
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      detected: found.length > 0,
      detail: found.length > 0
        ? binaryDetail(found, ["devin"])
        : "Devin CLI not found; Devin Cloud setup remains available from the Customize UI.",
      binaries: found,
    };
  },
  async planInstall(ctx) {
    const cli = await ctx.which("devin");
    if (cli !== null && cli !== undefined) {
      return commandsPlan({
        id: "devin-cloud",
        source: "remote",
        commands: [command("devin", ["plugins", "install", `${REPOSITORY}#harnesses/devin-cloud`])],
        summary: "Install the Orrery Cloud MCP Integration into Devin.",
      });
    }
    return manualPlan({
      id: "devin-cloud",
      source: "remote",
      steps: [
        "Open Devin Customize → Plugins → Add plugin → From repository.",
        `Use repository \`${REPOSITORY}\` with subdirectory \`harnesses/devin-cloud\`.`,
        "On the plugin's Connect sheet, set `ORRERY_URL` to your base URL and `ORRERY_TOKEN` to your API key.",
        "The remote MCP endpoint is `${ORRERY_URL}/mcp`; the Authorization header is `Bearer ${ORRERY_TOKEN}`.",
      ],
      summary: "Finish the Devin Cloud plugin and Connect-sheet setup in the Customize UI.",
    });
  },
  async planUninstall(ctx) {
    const cli = await ctx.which("devin");
    if (cli !== null && cli !== undefined) {
      return commandsPlan({
        id: "devin-cloud",
        source: "remote",
        commands: [command("devin", ["plugins", "remove", "orrery-cloud", "--yes"])],
        summary: "Remove the Orrery Cloud MCP Integration from Devin.",
      });
    }
    return manualPlan({
      id: "devin-cloud",
      source: "remote",
      steps: [
        "Open Devin Customize → Plugins.",
        "Select `orrery-cloud` and remove the plugin.",
      ],
      summary: "Remove the Orrery Cloud plugin from Devin Customize.",
    });
  },
  async postInstallNotes() {
    return [
      "For Devin Cloud, use Customize → Plugins → Add plugin → From repository with "
        + `${REPOSITORY} and subdirectory harnesses/devin-cloud.`,
      "Fill the Connect sheet: `ORRERY_URL` is your base URL and `ORRERY_TOKEN` is your API key; "
        + "the remote endpoint is `${ORRERY_URL}/mcp`.",
      "Devin Cloud ships no local hooks; the bundled orrery-workflow skill teaches explicit check-ins.",
    ];
  },
});

async function bundledOrRemote(ctx, id, bundledPlan, remotePlan) {
  const source = await ctx.effectiveSource(id);
  if (source === "bundled") {
    const bundle = await ctx.bundleDir(id);
    if (bundle === null) return errorPlan({ id, source, message: missingBundle(id) });
    return bundledPlan(bundle, source);
  }
  return remotePlan(source);
}

const geminiCli = defineHarness({
  id: "gemini-cli",
  name: "Gemini CLI",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["gemini"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["gemini"]), binaries: found };
  },
  async planInstall(ctx) {
    return bundledOrRemote(
      ctx,
      "gemini-cli",
      (bundle, source) => commandsPlan({
        id: "gemini-cli",
        source,
        commands: [command("gemini", [
          "extensions", "install", bundle, "--consent", "--skip-settings",
        ])],
        summary: "Install the Orrery extension from its standalone root-manifest bundle.",
      }),
      (source) => manualPlan({
        id: "gemini-cli",
        source,
        steps: [
          "Clone or download this repository so harnesses/gemini-cli/gemini-extension.json is available.",
          "Run `gemini extensions install ./harnesses/gemini-cli --consent --skip-settings` from the clone.",
          "Run `gemini extensions config orrery` to review the credential settings.",
        ],
        summary: "Gemini CLI needs a clone or release bundle with the manifest at its root.",
      }),
    );
  },
  async planUninstall() {
    return commandsPlan({
      id: "gemini-cli",
      source: "native",
      commands: [command("gemini", ["extensions", "uninstall", "orrery"])],
      summary: "Uninstall the Orrery extension from Gemini CLI.",
    });
  },
  async postInstallNotes() {
    return [
      "Gemini CLI rejects a subdirectory of a Git URL; use a clone, release archive, or root-manifest mirror.",
      "Run `gemini extensions config orrery` to review the extension's credentials.",
    ];
  },
});

const antigravity = defineHarness({
  id: "antigravity",
  name: "Google Antigravity",
  kind: "bridge",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["agy"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["agy"]), binaries: found };
  },
  async planInstall(ctx) {
    return bundledOrRemote(
      ctx,
      "antigravity",
      (bundle, source) => commandsPlan({
        id: "antigravity",
        source,
        commands: [command("agy", ["plugin", "install", bundle])],
        summary: "Install the Orrery Integration from its standalone bundle.",
      }),
      (source) => manualPlan({
        id: "antigravity",
        source,
        steps: [
          "Clone or download this repository so harnesses/antigravity/plugin.json is available.",
          "Run `agy plugin install ./harnesses/antigravity` from the clone.",
          "Run `agy plugin list` to confirm the Orrery Integration is loaded.",
        ],
        summary: "Antigravity needs a standalone bundle or a clone with the manifest at the plugin root.",
      }),
    );
  },
  async planUninstall() {
    return commandsPlan({
      id: "antigravity",
      source: "native",
      commands: [command("agy", ["plugin", "uninstall", "orrery"])],
      summary: "Uninstall the Orrery Integration from Google Antigravity.",
    });
  },
  async postInstallNotes() {
    return [
      "Run `agy plugin list` to confirm the Orrery Integration is loaded.",
      "Antigravity also installs from a standalone release bundle with plugin.json at its root.",
    ];
  },
});

const pi = defineHarness({
  id: "pi",
  name: "Pi",
  kind: "in-process",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["pi"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["pi"]), binaries: found };
  },
  async planInstall(ctx) {
    return bundledOrRemote(
      ctx,
      "pi",
      (bundle, source) => commandsPlan({
        id: "pi",
        source,
        commands: [command("pi", ["install", bundle])],
        summary: "Install the Orrery Pi package from its standalone bundle.",
      }),
      (source) => commandsPlan({
        id: "pi",
        source,
        commands: [command("pi", ["install", "npm:@forge-orbit/pi-orrery"])],
        summary: "Install the published Orrery Pi package.",
      }),
    );
  },
  async planUninstall(ctx) {
    return bundledOrRemote(
      ctx,
      "pi",
      (bundle, source) => commandsPlan({
        id: "pi",
        source,
        commands: [command("pi", ["remove", bundle])],
        summary: "Remove the bundled Orrery Pi package.",
      }),
      (source) => commandsPlan({
        id: "pi",
        source,
        commands: [command("pi", ["remove", "npm:@forge-orbit/pi-orrery"])],
        summary: "Remove the published Orrery Pi package.",
      }),
    );
  },
  async postInstallNotes() {
    return [
      "Prefer a global install (without `-l`) so Project Trust does not block the package across repositories.",
      "Orrery's remote /mcp endpoint and the native orrery_wait_for_input tool load with Pi.",
    ];
  },
});

const opencode = defineHarness({
  id: "opencode",
  name: "OpenCode V2",
  kind: "in-process",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["opencode"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["opencode"]), binaries: found };
  },
  async planInstall(ctx) {
    return bundledOrRemote(
      ctx,
      "opencode",
      (bundle, source) => manualPlan({
        id: "opencode",
        source,
        steps: [
          "Add the local Orrery bundle to the `plugins` array in `opencode.json` or `opencode.jsonc`:",
          `  "${bundle}"`,
          "Use --source remote to install the published npm package with `opencode plugin add @forge-orbit/opencode-orrery` instead.",
        ],
        summary: "Add the local Orrery OpenCode Integration to opencode.json.",
      }),
      (source) => commandsPlan({
        id: "opencode",
        source,
        commands: [command("opencode", ["plugin", "add", "@forge-orbit/opencode-orrery"])],
        summary: "Add the published Orrery OpenCode Integration.",
      }),
    );
  },
  async planUninstall(ctx) {
    return bundledOrRemote(
      ctx,
      "opencode",
      (bundle, source) => manualPlan({
        id: "opencode",
        source,
        steps: [
          "Remove the Orrery bundle entry from the `plugins` array in `opencode.json` or `opencode.jsonc`:",
          `  "${bundle}"`,
          "If installed via npm, run `opencode plugin remove @forge-orbit/opencode-orrery` (or pass --source remote).",
        ],
        summary: "Remove the local Orrery OpenCode Integration from opencode.json.",
      }),
      (source) => commandsPlan({
        id: "opencode",
        source,
        commands: [command("opencode", ["plugin", "remove", "@forge-orbit/opencode-orrery"])],
        summary: "Remove the published Orrery OpenCode Integration.",
      }),
    );
  },
  async postInstallNotes() {
    return [
      "Restart OpenCode so the Integration and its remote MCP server load.",
      "For a local bundle install, add its path to the `plugins` array in opencode.json; remove the entry to uninstall.",
      "Keep credential sources unmixed (ADR 0001); OpenCode plugin options are a third exclusive source.",
    ];
  },
});

const hermes = defineHarness({
  id: "hermes",
  name: "Hermes Agent",
  kind: "in-process",
  async detect(ctx) {
    const found = await detectBinaries(ctx, ["hermes"]);
    return { id: this.id, name: this.name, kind: this.kind, detected: found.length > 0,
      detail: binaryDetail(found, ["hermes"]), binaries: found };
  },
  async planInstall() {
    // `hermes plugins install` interprets local filesystem paths as GitHub
    // `owner/repo` shorthand and prompts on `pyproject.toml` unless `--yes-deps`
    // is passed. Always install from the canonical GitHub subdirectory with
    // `--enable --yes-deps`.
    return commandsPlan({
      id: "hermes",
      source: "remote",
      commands: [command("hermes", [
        "plugins", "install", `${REPOSITORY}/harnesses/hermes`, "--enable", "--yes-deps",
      ])],
      summary: "Install and enable the Orrery Hermes Integration from this repository.",
    });
  },
  async planUninstall() {
    return commandsPlan({
      id: "hermes",
      source: "native",
      commands: [command("hermes", ["plugins", "remove", "orrery"])],
      summary: "Remove the Orrery Integration from Hermes Agent.",
    });
  },
  async postInstallNotes() {
    return [
      "Run `hermes orrery setup` to add the secret-free `mcp_servers.orrery` block to `~/.hermes/config.yaml`.",
      "Configure `ORRERY_URL` and `ORRERY_API_KEY` in `~/.hermes/.env` for Hermes's native `mcp_servers.orrery`.",
      "Hermes requires Python 3.10+ and uses only the standard library.",
    ];
  },
});

/** All ten adapters in display order. */
export const HARNESSES = Object.freeze([
  claudeCode,
  codex,
  cursor,
  devin,
  devinCloud,
  geminiCli,
  antigravity,
  pi,
  opencode,
  hermes,
]);

/** Look up one adapter by Integration ID. */
export function getHarness(id) {
  return HARNESSES.find((harness) => harness.id === id) ?? null;
}

/** Detect every Harness. Detection only pre-selects; every adapter stays selectable. */
export async function detectAllHarnesses(ctx) {
  const detections = [];
  for (const harness of HARNESSES) {
    const detection = await harness.detect(ctx);
    detections.push({
      id: harness.id,
      name: harness.name,
      kind: harness.kind,
      ...detection,
    });
  }
  return detections;
}
