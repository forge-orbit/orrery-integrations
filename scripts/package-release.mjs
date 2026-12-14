// Zero-dependency release packager for every Orrery Integration.
//
// Stages a clean, standalone `<out>/bundles/<id>/` directory per Integration,
// then writes deterministic POSIX USTAR `.tar.gz` archives and a SHA256SUMS
// manifest. `--bundles-only` skips the archives and stages directly into
// `<out>/<id>/` for the installer package's `prepack`. Node 22+ built-ins only:
// `node:zlib` for gzip and `node:crypto` for checksums, so it runs the same on
// Linux, macOS, and Windows without invoking an external `tar` or `zip` binary.
//
// Before staging it refuses to run while any Bridge Integration's bundled copy
// of `shared/{credentials,inbox-wait,mcp-stdio,hook-runtime}.mjs` or any JS
// In-Process Integration's `src/shared/` copy has drifted from the canonical
// `shared/` modules (ADR 0002 and ADR 0004). Python In-Process Integrations
// (Hermes) keep their own stdlib runtime and ship without JS shared copies.
//
// Usage: `node scripts/package-release.mjs [--out <dir>]`
import { createHash } from "node:crypto";
import { copyFile, chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  IN_PROCESS_SHARED_MODULES,
  INSTALLER_SHARED_MODULES,
  SHARED_MODULES,
  SHARED_SKILL_RELATIVE_PATH,
  bridgeIntegrations,
  inProcessIntegrations,
  installerPackageExists,
  isBridgeIntegration,
  isInProcessIntegration,
  jsInProcessIntegrations,
  pythonInProcessIntegrations,
} from "./sync-shared.mjs";

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const DEFAULT_OUT_DIR = join(ROOT, "dist", "release");

/** Every Integration runtime model: bridge hooks, remote cloud, or in-process. */
export const INTEGRATION_KINDS = Object.freeze(["bridge", "cloud", "in-process"]);

/** Files and directories that never belong in a standalone bundle. */
const EXCLUDED_FILE_NAMES = new Set([".DS_Store"]);
const EXCLUDED_DIRECTORY_NAMES = new Set([
  ".git",
  ".pytest_cache",
  "__pycache__",
  "dist",
  "node_modules",
  "coverage",
  "tests",
]);
const MARKDOWN_LINK = /\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+["'][^)]*["'])?\s*\)/g;
const MARKDOWN_REFERENCE = /^\s*\[[^\]]+\]:\s*(\S+)/gm;
const QUOTED_RELATIVE = /["'](\.{1,2}\/[^"'\n]*)["']/g;
const PYTHON_RELATIVE_IMPORT = /^[ \t]*from[ \t]+(\.+)[A-Za-z0-9_.]*[ \t]+import\b/gm;
const CODE_EXTENSIONS = new Set([".cjs", ".js", ".json", ".mjs", ".py", ".ts"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

/** Every Integration directory under `harnesses/`, sorted by ID. */
export async function discoverIntegrations({ root = ROOT } = {}) {
  const entries = await readdir(join(root, "harnesses"), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .filter((entry) => !EXCLUDED_DIRECTORY_NAMES.has(entry.name))
    .map((entry) => entry.name)
    .toSorted();
}

/** Every Bridge Integration: an Integration that ships a `scripts/report-hook.mjs`. */
export async function discoverBridgeIntegrations({ root = ROOT } = {}) {
  return bridgeIntegrations(join(root, "harnesses"));
}

/** Every In-Process Integration: a JS package or a Python `plugin.yaml` package. */
export async function discoverInProcessIntegrations({ root = ROOT } = {}) {
  return inProcessIntegrations(join(root, "harnesses"));
}

/**
 * Classify one Integration by its runtime model. Bridge Integrations win over a
 * package shape because bundled hook scripts are never part of an in-process
 * package; everything without bridge scripts or an in-process package is a
 * Cloud MCP Integration.
 */
export async function integrationKind(id, { root = ROOT } = {}) {
  const harnessesDir = join(root, "harnesses");
  if (await isBridgeIntegration(harnessesDir, id)) return "bridge";
  if (await isInProcessIntegration(harnessesDir, id)) return "in-process";
  return "cloud";
}

async function readCanonical(root, name) {
  return readFile(join(root, "shared", name));
}

async function assertModulesMatch({
  root,
  id,
  directory,
  modules,
  canonical,
  baseDirectory = join(root, "harnesses", id),
  displayBase = `harnesses/${id}`,
}) {
  for (const name of modules) {
    const bundledPath = join(baseDirectory, directory, name);
    let bundled;
    try {
      bundled = await readFile(bundledPath);
    } catch {
      throw new Error(
        `Bundled shared runtime is missing: ${displayBase}/${directory}/${name}. `
          + "Run `node scripts/sync-shared.mjs` before packaging.",
      );
    }
    if (!bundled.equals(canonical.get(name))) {
      throw new Error(
        `Bundled shared runtime drifted: ${displayBase}/${directory}/${name} `
          + `does not match shared/${name}. Run \`node scripts/sync-shared.mjs\` before packaging.`,
      );
    }
  }
}

/**
 * Refuse to package while a bundled shared runtime has drifted from `shared/`,
 * checking both Bridge Integrations (`scripts/`) and In-Process Integrations
 * (`src/shared/`). Returns the discovered IDs so callers can report coverage.
 */
export async function assertSharedRuntimeParity({ root = ROOT } = {}) {
  const canonical = new Map();
  for (const name of [
    ...SHARED_MODULES,
    ...IN_PROCESS_SHARED_MODULES,
    ...INSTALLER_SHARED_MODULES,
  ]) {
    if (!canonical.has(name)) canonical.set(name, await readCanonical(root, name));
  }

  const bridges = await discoverBridgeIntegrations({ root });
  const jsInProcess = await jsInProcessIntegrations(join(root, "harnesses"));
  const pythonInProcess = await pythonInProcessIntegrations(join(root, "harnesses"));
  const inProcess = [...new Set([...jsInProcess, ...pythonInProcess])].toSorted();
  const installer = await installerPackageExists(root);
  if (bridges.length === 0 && inProcess.length === 0 && !installer) {
    throw new Error("No Bridge or In-Process Integrations found under harnesses/.");
  }
  for (const id of bridges) {
    await assertModulesMatch({
      root, id, directory: "scripts", modules: SHARED_MODULES, canonical,
    });
  }
  for (const id of jsInProcess) {
    await assertModulesMatch({
      root,
      id,
      directory: join("src", "shared"),
      modules: IN_PROCESS_SHARED_MODULES,
      canonical,
    });
  }
  if (installer) {
    await assertModulesMatch({
      root,
      id: "installer",
      directory: join("src", "shared"),
      modules: INSTALLER_SHARED_MODULES,
      canonical,
      baseDirectory: join(root, "packages", "installer"),
      displayBase: "packages/installer",
    });
  }
  const skillParts = SHARED_SKILL_RELATIVE_PATH.split("/");
  const canonicalSkill = await readFile(join(root, "shared", ...skillParts)).catch(() => null);
  if (canonicalSkill !== null) {
    const targets = [
      ...[...new Set([...bridges, ...inProcess])].toSorted().map((id) => ({
        path: join(root, "harnesses", id, ...skillParts),
        display: `harnesses/${id}/${SHARED_SKILL_RELATIVE_PATH}`,
      })),
      ...(installer
        ? [{
          path: join(root, "packages", "installer", "src", "shared", ...skillParts),
          display: `packages/installer/src/shared/${SHARED_SKILL_RELATIVE_PATH}`,
        }]
        : []),
    ];
    for (const target of targets) {
      let bundled;
      try {
        bundled = await readFile(target.path);
      } catch {
        throw new Error(
          `Bundled shared skill is missing: ${target.display}. `
            + "Run `node scripts/sync-shared.mjs` before packaging.",
        );
      }
      if (!bundled.equals(canonicalSkill)) {
        throw new Error(
          `Bundled shared skill drifted: ${target.display} `
            + `does not match shared/${SHARED_SKILL_RELATIVE_PATH}. `
            + "Run `node scripts/sync-shared.mjs` before packaging.",
        );
      }
    }
  }
  return {
    bridges,
    inProcess,
    jsInProcess,
    pythonInProcess,
    installer,
    modules: [...SHARED_MODULES],
    inProcessModules: [...IN_PROCESS_SHARED_MODULES],
    installerModules: [...INSTALLER_SHARED_MODULES],
    skill: canonicalSkill !== null ? SHARED_SKILL_RELATIVE_PATH : null,
  };
}

/** Recursively list a bundle's files, skipping tests and monorepo scaffolding. */
async function listBundleFiles(directory, base = directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (EXCLUDED_DIRECTORY_NAMES.has(entry.name) && entry.isDirectory()) continue;
    if (EXCLUDED_FILE_NAMES.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listBundleFiles(absolute, base));
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".test.mjs")) continue;
    if (entry.name.endsWith(".pyc")) continue;
    if (/^test_.*\.py$/.test(entry.name)) continue;
    files.push({
      absolute,
      relativePath: relative(base, absolute).split(sep).join("/"),
    });
  }
  return files.toSorted((left, right) => (left.relativePath < right.relativePath ? -1 : 1));
}

function looksLikeText(buffer) {
  return !buffer.includes(0);
}

/** Collect relative path references that must stay inside the bundle. */
function relativeReferences(text, relativePath) {
  const references = [];
  const extension = posix.extname(relativePath).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(extension)) {
    for (const match of text.matchAll(MARKDOWN_LINK)) references.push(match[1]);
    for (const match of text.matchAll(MARKDOWN_REFERENCE)) references.push(match[1]);
  }
  if (CODE_EXTENSIONS.has(extension)) {
    for (const match of text.matchAll(QUOTED_RELATIVE)) references.push(match[1]);
  }
  return references;
}

/** True when `reference` climbs above the bundle root from `relativePath`. */
function escapesBundle(relativePath, reference) {
  if (reference.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(reference)) return false;
  const target = reference.replace(/^<|>$/g, "").split(/[?#]/, 1)[0];
  if (target !== ".." && !target.startsWith("./") && !target.startsWith("../")) return false;
  const directory = posix.dirname(relativePath.split(sep).join("/"));
  const resolved = posix.normalize(posix.join(directory, target));
  return resolved === ".." || resolved.startsWith("../");
}

function assertBundleContainment(text, relativePath, displayPath = relativePath) {
  for (const reference of relativeReferences(text, relativePath)) {
    if (!escapesBundle(relativePath, reference)) continue;
    throw new Error(
      `Staged file ${displayPath} links outside its bundle (${reference}); `
        + "a standalone bundle must not escape its own directory.",
    );
  }
  if (posix.extname(relativePath).toLowerCase() === ".py") {
    const directory = posix.dirname(relativePath.split(sep).join("/"));
    const depth = directory === "." ? 0 : directory.split("/").length;
    for (const match of text.matchAll(PYTHON_RELATIVE_IMPORT)) {
      if (match[1].length - 1 <= depth) continue;
      throw new Error(
        `Staged file ${displayPath} imports outside its bundle (${match[0].trim()}); `
          + "a standalone bundle must not escape its own directory.",
      );
    }
  }
}

/** Copy one Integration into `<bundleRoot>/<id>/`, preserving mode bits. */
async function stageBundle({ root, bundleRoot, id }) {
  const sourceDir = join(root, "harnesses", id);
  const bundleDir = join(bundleRoot, id);
  let count = 0;
  for (const file of await listBundleFiles(sourceDir)) {
    const destination = join(bundleDir, file.relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(file.absolute, destination);
    const { mode } = await stat(file.absolute);
    await chmod(destination, mode & 0o7777);
    const contents = await readFile(destination);
    if (looksLikeText(contents)) {
      assertBundleContainment(
        contents.toString("utf8"),
        file.relativePath,
        `harnesses/${id}/${file.relativePath}`,
      );
    }
    count += 1;
  }
  return { id, directory: bundleDir, files: count };
}

function splitUstarPath(name) {
  if (Buffer.byteLength(name) <= 100) return { prefix: "", name };
  const segments = name.split("/");
  let prefix = "";
  let index = 0;
  while (index < segments.length - 1) {
    const candidate = segments.slice(0, index + 1).join("/");
    if (Buffer.byteLength(candidate) > 155) break;
    prefix = candidate;
    index += 1;
  }
  const baseName = segments.slice(index).join("/");
  if (!prefix || Buffer.byteLength(baseName) > 100) {
    throw new Error(`Path is too long for a POSIX USTAR archive: ${name}`);
  }
  return { prefix, name: baseName };
}

function writeOctal(header, offset, width, value) {
  const octal = value.toString(8);
  if (octal.length > width - 1) throw new Error(`Value ${value} does not fit in a ${width}-byte field`);
  header.write(`${octal.padStart(width - 1, "0")}\0`, offset, width, "ascii");
}

/** One 512-byte POSIX USTAR header with a normalized mtime and no owner data. */
function tarHeader({ name, mode, size, typeflag }) {
  const header = Buffer.alloc(512);
  const split = splitUstarPath(name);
  header.write(split.name, 0, 100, "utf8");
  header.write(split.prefix, 345, 155, "utf8");
  writeOctal(header, 100, 8, mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.write("        ", 148, 8, "ascii");
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/**
 * Build a deterministic gzip-compressed USTAR archive from a directory.
 * Entries are sorted, mtimes are zero, and mode bits are preserved.
 */
export async function createTarGz(directory) {
  const chunks = [];
  for (const file of await listBundleFiles(directory)) {
    const contents = await readFile(file.absolute);
    const { mode } = await stat(file.absolute);
    chunks.push(tarHeader({
      name: file.relativePath,
      mode,
      size: contents.length,
      typeflag: "0",
    }));
    chunks.push(contents);
    const padding = (512 - (contents.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

async function readVersion(root) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    throw new Error("package.json must declare a version before packaging a release.");
  }
  return manifest.version;
}

/**
 * Stage every Integration. By default also write release archives plus checksums;
 * `bundlesOnly` stops after staging the standalone directories for the
 * installer package's `prepack` step.
 *
 * @param {{ outDir?: string, root?: string, bundlesOnly?: boolean }} [options]
 * @returns {Promise<{
 *   outDir: string,
 *   root: string,
 *   version: string,
 *   bundlesOnly: boolean,
 *   bundleRoot: string,
 *   integrations: string[],
 *   kinds: Record<string, "bridge" | "cloud" | "in-process">,
 *   bridges: string[],
 *   inProcess: string[],
 *   installer: boolean,
 *   bundles: Array<{ id: string, directory: string, files: number }>,
 *   archives: Array<{ id: string, path: string, sha256: string, bytes: number }>,
 *   checksumFile: string | null,
 * }>}
 */
export async function packageRelease({
  outDir = DEFAULT_OUT_DIR,
  root = ROOT,
  bundlesOnly = false,
} = {}) {
  const rootDir = resolve(root);
  const targetDir = resolve(outDir);
  if (targetDir === rootDir || rootDir.startsWith(`${targetDir}${sep}`)) {
    throw new Error(`Refusing to package into ${targetDir}: it contains the repository itself.`);
  }

  const version = await readVersion(rootDir);
  // Fail fast before creating or clearing the output directory.
  const { bridges, inProcess, installer } = await assertSharedRuntimeParity({ root: rootDir });
  const integrations = await discoverIntegrations({ root: rootDir });
  const kinds = {};
  for (const id of integrations) {
    kinds[id] = await integrationKind(id, { root: rootDir });
  }

  await rm(targetDir, { recursive: true, force: true });
  const bundleRoot = bundlesOnly ? targetDir : join(targetDir, "bundles");
  await mkdir(bundleRoot, { recursive: true });
  if (!bundlesOnly) await mkdir(join(targetDir, "archives"), { recursive: true });

  const bundles = [];
  const archives = [];
  const checksumLines = [];
  for (const id of integrations) {
    bundles.push(await stageBundle({ root: rootDir, bundleRoot, id }));
    if (bundlesOnly) continue;

    const archiveName = `orrery-${id}-v${version}.tar.gz`;
    const archiveRelativePath = `archives/${archiveName}`;
    const archivePath = join(targetDir, archiveRelativePath);
    const archive = await createTarGz(join(bundleRoot, id));
    await writeFile(archivePath, archive);
    const sha256 = createHash("sha256").update(archive).digest("hex");
    archives.push({ id, path: archivePath, sha256, bytes: archive.length });
    checksumLines.push(`${sha256}  ${archiveRelativePath}`);
  }

  let checksumFile = null;
  if (!bundlesOnly) {
    checksumFile = join(targetDir, "SHA256SUMS");
    await writeFile(checksumFile, `${checksumLines.join("\n")}\n`);
  }

  return {
    outDir: targetDir,
    root: rootDir,
    version,
    bundlesOnly,
    bundleRoot,
    integrations,
    kinds,
    bridges,
    inProcess,
    installer,
    bundles,
    archives,
    checksumFile,
  };
}

function usage() {
  return "Usage: node scripts/package-release.mjs [--out <dir>] [--bundles-only]\n"
    + "  --bundles-only  Stage directly into <out>/<id>/; skip archives and SHA256SUMS.\n"
    + `Default output: ${DEFAULT_OUT_DIR}`;
}

async function main(argv) {
  let outDir = DEFAULT_OUT_DIR;
  let bundlesOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error("--out requires a directory.");
      outDir = resolve(value);
      index += 1;
    } else if (argument.startsWith("--out=")) {
      outDir = resolve(argument.slice("--out=".length));
    } else if (argument === "--bundles-only") {
      bundlesOnly = true;
    } else if (argument === "--help" || argument === "-h") {
      console.log(usage());
      return;
    } else {
      throw new Error(`Unknown argument: ${argument}\n${usage()}`);
    }
  }

  const release = await packageRelease({ outDir, bundlesOnly });
  console.log(
    `Packaged ${release.integrations.length} Integrations v${release.version} `
      + `(${release.bridges.length} Bridge Integrations, ${release.inProcess.length} In-Process Integrations) `
      + `into ${release.outDir}${release.bundlesOnly ? " (bundles only)" : ""}`,
  );
  for (const archive of release.archives) {
    console.log(`  ${relative(release.outDir, archive.path).split(sep).join("/")}  ${archive.sha256}`);
  }
  if (release.checksumFile !== null) console.log(`Checksums: ${release.checksumFile}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`package-release: ${error.message}`);
    process.exitCode = 1;
  }
}
