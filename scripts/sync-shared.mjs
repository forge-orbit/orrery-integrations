// Copy the canonical shared runtime modules verbatim into every Integration.
//
// Bridge Integrations receive all four zero-dependency modules in their
// standalone `scripts/` directory. In-Process Integrations receive the three
// modules their native code imports in `src/shared/`. Each `harnesses/<id>/`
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

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SHARED_DIR = join(ROOT, "shared");
const HARNESSES_DIR = join(ROOT, "harnesses");

/**
 * Every `harnesses/<id>` directory that ships a `scripts/` bridge runtime.
 * Pass `harnessesDir` to inspect a fixture tree instead of this repository.
 */
export async function bridgeIntegrations(harnessesDir = HARNESSES_DIR) {
  const entries = await readdir(harnessesDir, { withFileTypes: true });
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const scripts = join(harnessesDir, entry.name, "scripts");
    const files = await readdir(scripts).catch(() => []);
    if (files.includes("report-hook.mjs")) ids.push(entry.name);
  }
  return ids.toSorted();
}

/**
 * Every `harnesses/<id>` In-Process Integration: a standalone package with a
 * `package.json` and a `src/` directory, and no `scripts/report-hook.mjs`
 * bridge entrypoint. Pass `harnessesDir` to inspect a fixture tree.
 */
export async function inProcessIntegrations(harnessesDir = HARNESSES_DIR) {
  const entries = await readdir(harnessesDir, { withFileTypes: true });
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(harnessesDir, entry.name);
    const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (!files.some((file) => file.isFile() && file.name === "package.json")) continue;
    if (!files.some((file) => file.isDirectory() && file.name === "src")) continue;
    const scripts = await readdir(join(directory, "scripts")).catch(() => []);
    if (scripts.includes("report-hook.mjs")) continue;
    ids.push(entry.name);
  }
  return ids.toSorted();
}

async function copyModules({ target, modules, written }) {
  await mkdir(target, { recursive: true });
  for (const name of modules) {
    const source = join(SHARED_DIR, name);
    await readFile(source); // fail loudly when a canonical module is missing
    await copyFile(source, join(target, name));
    written.push(relative(ROOT, join(target, name)).split(sep).join("/"));
  }
}

export async function syncShared() {
  const written = [];
  for (const id of await bridgeIntegrations()) {
    await copyModules({
      target: join(HARNESSES_DIR, id, "scripts"),
      modules: SHARED_MODULES,
      written,
    });
  }
  for (const id of await inProcessIntegrations()) {
    await copyModules({
      target: join(HARNESSES_DIR, id, "src", "shared"),
      modules: IN_PROCESS_SHARED_MODULES,
      written,
    });
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bridges = await bridgeIntegrations();
  const inProcess = await inProcessIntegrations();
  const written = await syncShared();
  for (const path of written) console.log(`synced ${path}`);
  console.log(
    `${written.length} files synced across ${bridges.length} Bridge Integrations`
      + ` and ${inProcess.length} In-Process Integrations.`,
  );
}
