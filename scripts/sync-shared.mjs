// Copy the three canonical shared bridge runtime modules verbatim into every
// Bridge Integration's standalone `scripts/` directory.
//
// Each `harnesses/<id>/` directory is installed standalone on a user's machine,
// so it cannot import `../../shared/...` at run time (ADR 0002). This script is
// the single sync step; `npm test` enforces byte-for-byte parity afterwards.
//
// Zero dependencies. Usage: `node scripts/sync-shared.mjs` (or `pnpm sync:shared`).
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SHARED_MODULES = Object.freeze([
  "credentials.mjs",
  "mcp-stdio.mjs",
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

export async function syncShared() {
  const written = [];
  for (const id of await bridgeIntegrations()) {
    const target = join(HARNESSES_DIR, id, "scripts");
    await mkdir(target, { recursive: true });
    for (const name of SHARED_MODULES) {
      const source = join(SHARED_DIR, name);
      await readFile(source); // fail loudly when a canonical module is missing
      await copyFile(source, join(target, name));
      written.push(`harnesses/${id}/scripts/${name}`);
    }
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const written = await syncShared();
  for (const path of written) console.log(`synced ${path}`);
  console.log(`${written.length} files synced across ${written.length / SHARED_MODULES.length} Bridge Integrations.`);
}
