// Copy the canonical shared runtime modules verbatim into every Integration.
//
// Bridge Integrations receive all four zero-dependency modules in their
// standalone `scripts/` directory. JS In-Process Integrations receive the three
// modules their native code imports in `src/shared/`. Python In-Process
// Integrations keep their own standard-library runtime and are never synced.
// Each `harnesses/<id>/`
// directory is installed standalone on a user's machine, so it cannot import
// `../../shared/...` at run time (ADR 0002 and ADR 0004). This script is the
// single sync step; `npm test` enforces byte-for-byte parity afterwards.
//
// Zero dependencies. Usage: `node scripts/sync-shared.mjs` (or `pnpm sync:shared`).
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Modules copied into every Bridge Integration's `scripts/` directory. */
export const SHARED_MODULES = Object.freeze([
  "credentials.mjs",
  "inbox-wait.mjs",
  "mcp-stdio.mjs",
  "hook-runtime.mjs",
]);

/** Modules copied into every In-Process Integration's `src/shared/` directory. */
export const IN_PROCESS_SHARED_MODULES = Object.freeze([
  "credentials.mjs",
  "inbox-wait.mjs",
  "hook-runtime.mjs",
]);

/**
 * Modules copied into the installer CLI package. The installer reuses the
 * canonical credential resolver, `/mcp` caller, and redaction helper instead of
 * maintaining a second copy of any of them.
 */
export const INSTALLER_SHARED_MODULES = IN_PROCESS_SHARED_MODULES;

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SHARED_DIR = join(ROOT, "shared");
const HARNESSES_DIR = join(ROOT, "harnesses");

/** True when `packages/installer/package.json` names the publishable CLI. */
export async function installerPackageExists(rootDir = ROOT) {
  try {
    const manifest = JSON.parse(
      await readFile(join(rootDir, "packages", "installer", "package.json"), "utf8"),
    );
    return manifest?.name === "@forge-orbit/orrery-integrations";
  } catch {
    return false;
  }
}

/** True when `harnesses/<id>` ships a `scripts/report-hook.mjs` bridge entrypoint. */
export async function isBridgeIntegration(harnessesDir, id) {
  const files = await readdir(join(harnessesDir, id, "scripts")).catch(() => []);
  return files.includes("report-hook.mjs");
}

/**
 * Every `harnesses/<id>` directory whose predicate returns true, sorted.
 * Pass `harnessesDir` to inspect a fixture tree instead of this repository.
 */
async function integrationsMatching(harnessesDir, predicate) {
  const entries = await readdir(harnessesDir, { withFileTypes: true });
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await predicate(harnessesDir, entry.name)) ids.push(entry.name);
  }
  return ids.toSorted();
}

/**
 * Every `harnesses/<id>` directory that ships a `scripts/` bridge runtime.
 * Pass `harnessesDir` to inspect a fixture tree instead of this repository.
 */
export async function bridgeIntegrations(harnessesDir = HARNESSES_DIR) {
  return integrationsMatching(harnessesDir, isBridgeIntegration);
}

/**
 * True when `harnesses/<id>` is a JavaScript/TypeScript in-process package with
 * a `package.json` and a `src/` directory, and no `scripts/report-hook.mjs`
 * bridge entrypoint.
 */
export async function isJsInProcessIntegration(harnessesDir, id) {
  const directory = join(harnessesDir, id);
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  if (!files.some((file) => file.isFile() && file.name === "package.json")) return false;
  if (!files.some((file) => file.isDirectory() && file.name === "src")) return false;
  return !(await isBridgeIntegration(harnessesDir, id));
}

/**
 * True when `harnesses/<id>` is a Python in-process package with a
 * `plugin.yaml` and an `__init__.py`, and no `scripts/report-hook.mjs`
 * bridge entrypoint. Python packages have no `src/shared/` copy to sync.
 */
export async function isPythonInProcessIntegration(harnessesDir, id) {
  const directory = join(harnessesDir, id);
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const has = (name) => files.some((file) => file.isFile() && file.name === name);
  if (!has("plugin.yaml") || !has("__init__.py")) return false;
  return !(await isBridgeIntegration(harnessesDir, id));
}

/** True when `harnesses/<id>` is an In-Process Integration of either language. */
export async function isInProcessIntegration(harnessesDir, id) {
  return (await isJsInProcessIntegration(harnessesDir, id))
    || (await isPythonInProcessIntegration(harnessesDir, id));
}

/**
 * Every JavaScript/TypeScript `harnesses/<id>` In-Process Integration. These
 * receive the three synced modules in `src/shared/`.
 */
export async function jsInProcessIntegrations(harnessesDir = HARNESSES_DIR) {
  return integrationsMatching(harnessesDir, isJsInProcessIntegration);
}

/** Every Python `harnesses/<id>` In-Process Integration (for example Hermes). */
export async function pythonInProcessIntegrations(harnessesDir = HARNESSES_DIR) {
  return integrationsMatching(harnessesDir, isPythonInProcessIntegration);
}

/**
 * Every `harnesses/<id>` In-Process Integration, regardless of language. Pass
 * `harnessesDir` to inspect a fixture tree.
 */
export async function inProcessIntegrations(harnessesDir = HARNESSES_DIR) {
  const ids = new Set([
    ...await jsInProcessIntegrations(harnessesDir),
    ...await pythonInProcessIntegrations(harnessesDir),
  ]);
  return [...ids].toSorted();
}

async function copyModules({ rootDir, sharedDir, target, modules, written }) {
  await mkdir(target, { recursive: true });
  for (const name of modules) {
    const source = join(sharedDir, name);
    await readFile(source); // fail loudly when a canonical module is missing
    await copyFile(source, join(target, name));
    written.push(relative(rootDir, join(target, name)).split(sep).join("/"));
  }
}

/**
 * Sync both runtime tiers. Pass `rootDir`, `sharedDir`, and `harnessesDir` to
 * exercise a disposable fixture tree instead of this repository.
 *
 * @param {{ rootDir?: string, sharedDir?: string, harnessesDir?: string }} [options]
 */
export async function syncShared({
  rootDir = ROOT,
  sharedDir = join(rootDir, "shared"),
  harnessesDir = join(rootDir, "harnesses"),
} = {}) {
  const written = [];
  for (const id of await bridgeIntegrations(harnessesDir)) {
    await copyModules({
      rootDir,
      sharedDir,
      target: join(harnessesDir, id, "scripts"),
      modules: SHARED_MODULES,
      written,
    });
  }
  for (const id of await jsInProcessIntegrations(harnessesDir)) {
    await copyModules({
      rootDir,
      sharedDir,
      target: join(harnessesDir, id, "src", "shared"),
      modules: IN_PROCESS_SHARED_MODULES,
      written,
    });
  }
  if (await installerPackageExists(rootDir)) {
    await copyModules({
      rootDir,
      sharedDir,
      target: join(rootDir, "packages", "installer", "src", "shared"),
      modules: INSTALLER_SHARED_MODULES,
      written,
    });
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bridges = await bridgeIntegrations();
  const jsInProcess = await jsInProcessIntegrations();
  const pythonInProcess = await pythonInProcessIntegrations();
  const installer = await installerPackageExists();
  const written = await syncShared();
  for (const path of written) console.log(`synced ${path}`);
  console.log(
    `${written.length} files synced across ${bridges.length} Bridge Integrations`
      + ` and ${jsInProcess.length} JS In-Process Integrations`
      + `${installer ? " plus the installer CLI" : ""}.`,
  );
  if (pythonInProcess.length > 0) {
    console.log(
      `Python In-Process Integrations keep their own stdlib runtime: ${pythonInProcess.join(", ")}.`,
    );
  }
}
