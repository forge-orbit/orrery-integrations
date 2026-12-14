// Canonical skill installation (`~/.agents/skills/orrery-workflow`) and
// per-Harness symlinks for `@forge-orbit/orrery-integrations`.
//
// Writes the canonical `orrery-workflow` SKILL.md into `~/.agents/skills/` and
// symlinks each installed local Harness's global skills folder to it (using a
// relative symlink on POSIX and a directory junction on Windows). Existing
// non-symlink directories are never overwritten or deleted.
//
// Zero runtime dependencies: Node 22 built-ins plus the synced credentials core.
import {
  lstat as lstatPromise,
  mkdir as mkdirPromise,
  readFile as readFilePromise,
  readlink as readlinkPromise,
  rm as rmPromise,
  symlink as symlinkPromise,
  unlink as unlinkPromise,
  writeFile as writeFilePromise,
} from "node:fs/promises";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde, homeDirectory, trimmed } from "./shared/credentials.mjs";

export const SKILL_NAME = "orrery-workflow";
export const BUNDLED_SKILL_FILE = fileURLToPath(
  new URL("./shared/skills/orrery-workflow/SKILL.md", import.meta.url),
);

/** Local Harnesses that support a global skills folder symlinked to `~/.agents/skills/`. */
export const SKILL_HARNESS_IDS = Object.freeze([
  "claude-code",
  "codex",
  "cursor",
  "devin",
  "gemini-cli",
  "antigravity",
  "pi",
  "opencode",
  "hermes",
]);

function pathFor(platform) {
  return platform === "win32" ? win32 : posix;
}

function defaultFs() {
  return {
    lstat: lstatPromise,
    mkdir: mkdirPromise,
    readFile: readFilePromise,
    readlink: readlinkPromise,
    rm: rmPromise,
    symlink: symlinkPromise,
    unlink: unlinkPromise,
    writeFile: writeFilePromise,
  };
}

function envPath(env, name, { platform }) {
  const value = trimmed(env?.[name]);
  if (value === null) return null;
  try {
    return expandTilde(value, { env, platform });
  } catch {
    return null;
  }
}

function configRoot({ env, platform }) {
  const path = pathFor(platform);
  if (platform === "win32") {
    const appData = envPath(env, "APPDATA", { platform });
    if (appData !== null) return appData;
    const home = homeDirectory(env, platform);
    return home === null ? null : path.join(home, "AppData", "Roaming");
  }
  const xdg = envPath(env, "XDG_CONFIG_HOME", { platform });
  if (xdg !== null) return xdg;
  const home = homeDirectory(env, platform);
  return home === null ? null : path.join(home, ".config");
}

/** Canonical installed skill directory: `~/.agents/skills/orrery-workflow`. */
export function canonicalSkillDir({ env = process.env, platform = process.platform } = {}) {
  const home = homeDirectory(env, platform);
  if (home === null) return null;
  return pathFor(platform).join(home, ".agents", "skills", SKILL_NAME);
}

/**
 * Harness-specific global skills directory entry for `orrery-workflow`, or
 * `null` for cloud-only Harnesses (`devin-cloud`) or when no home path exists.
 */
export function harnessSkillDir(id, { env = process.env, platform = process.platform } = {}) {
  const path = pathFor(platform);
  const home = homeDirectory(env, platform);
  switch (id) {
    case "claude-code": {
      const root = envPath(env, "CLAUDE_CONFIG_DIR", { platform })
        ?? (home === null ? null : path.join(home, ".claude"));
      return root === null ? null : path.join(root, "skills", SKILL_NAME);
    }
    case "codex": {
      const root = envPath(env, "CODEX_HOME", { platform })
        ?? (home === null ? null : path.join(home, ".codex"));
      return root === null ? null : path.join(root, "skills", SKILL_NAME);
    }
    case "cursor":
      return home === null ? null : path.join(home, ".cursor", "skills", SKILL_NAME);
    case "devin": {
      const config = configRoot({ env, platform });
      return config === null ? null : path.join(config, "devin", "skills", SKILL_NAME);
    }
    case "gemini-cli":
      return home === null ? null : path.join(home, ".gemini", "skills", SKILL_NAME);
    case "antigravity":
      return home === null ? null : path.join(home, ".gemini", "config", "skills", SKILL_NAME);
    case "pi": {
      const root = envPath(env, "PI_CODING_AGENT_DIR", { platform })
        ?? (home === null ? null : path.join(home, ".pi", "agent"));
      return root === null ? null : path.join(root, "skills", SKILL_NAME);
    }
    case "opencode": {
      const config = configRoot({ env, platform });
      return config === null ? null : path.join(config, "opencode", "skills", SKILL_NAME);
    }
    case "hermes": {
      const root = envPath(env, "HERMES_HOME", { platform })
        ?? (home === null ? null : path.join(home, ".hermes"));
      return root === null ? null : path.join(root, "skills", SKILL_NAME);
    }
    default:
      return null;
  }
}

function normalizeResolved(value, platform) {
  const normalized = pathFor(platform).resolve(value);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left, right, platform) {
  return normalizeResolved(left, platform) === normalizeResolved(right, platform);
}

function sameSymlinkTarget(linkPath, existingTarget, canonicalDir, platform) {
  const path = pathFor(platform);
  const resolved = path.resolve(path.dirname(linkPath), existingTarget);
  return samePath(resolved, canonicalDir, platform);
}

function symlinkTargetFor(linkPath, canonicalDir, platform) {
  if (platform === "win32") return canonicalDir;
  const path = pathFor(platform);
  return path.relative(path.dirname(linkPath), canonicalDir);
}

async function safeLstat(fsImpl, targetPath) {
  try {
    return await fsImpl.lstat(targetPath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Install `orrery-workflow` into `~/.agents/skills/orrery-workflow/SKILL.md`
 * and symlink every selected local Harness's global skills directory to it.
 */
export async function installSkills({
  harnesses = [],
  env = process.env,
  platform = process.platform,
  dryRun = false,
  fs: fsOverrides = null,
  skillFile = BUNDLED_SKILL_FILE,
} = {}) {
  const fsImpl = { ...defaultFs(), ...(fsOverrides ?? {}) };
  const path = pathFor(platform);
  const canonicalDir = canonicalSkillDir({ env, platform });
  const uniqueIds = [...new Set(harnesses)];
  const targets = [];

  if (canonicalDir !== null) {
    for (const id of uniqueIds) {
      const linkPath = harnessSkillDir(id, { env, platform });
      if (linkPath === null) continue;
      targets.push({ harness: id, path: linkPath });
    }
  }

  if (canonicalDir === null || targets.length === 0) {
    return {
      ok: true,
      skipped: true,
      dryRun,
      skill: SKILL_NAME,
      canonicalDir,
      canonicalFile: null,
      links: [],
      writes: [],
      warnings: [],
    };
  }

  const canonicalFile = path.join(canonicalDir, "SKILL.md");
  let contents;
  try {
    contents = await fsImpl.readFile(skillFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" && fsOverrides?.readFile && skillFile === BUNDLED_SKILL_FILE) {
      contents = await readFilePromise(skillFile, "utf8");
    } else {
      throw error;
    }
  }
  const writes = [];
  const links = [];
  const warnings = [];
  const symlinkType = platform === "win32" ? "junction" : "dir";

  if (dryRun) {
    writes.push({ path: canonicalFile, action: "would-write" });
    for (const { harness, path: linkPath } of targets) {
      if (samePath(linkPath, canonicalDir, platform)) {
        links.push({ harness, path: linkPath, target: canonicalDir, action: "unchanged" });
        continue;
      }
      const target = symlinkTargetFor(linkPath, canonicalDir, platform);
      links.push({ harness, path: linkPath, target, action: "would-symlink" });
      writes.push({ path: linkPath, target, action: "would-symlink" });
    }
    return {
      ok: true,
      skipped: false,
      dryRun: true,
      skill: SKILL_NAME,
      canonicalDir,
      canonicalFile,
      links,
      writes,
      warnings,
    };
  }

  await fsImpl.mkdir(canonicalDir, { recursive: true });
  await fsImpl.writeFile(canonicalFile, contents, { mode: 0o644 });
  writes.push({ path: canonicalFile, action: "wrote" });

  for (const { harness, path: linkPath } of targets) {
    if (samePath(linkPath, canonicalDir, platform)) {
      links.push({ harness, path: linkPath, target: canonicalDir, action: "unchanged" });
      continue;
    }
    const target = symlinkTargetFor(linkPath, canonicalDir, platform);
    const existing = await safeLstat(fsImpl, linkPath);
    if (existing === null) {
      await fsImpl.mkdir(path.dirname(linkPath), { recursive: true });
      await fsImpl.symlink(target, linkPath, symlinkType);
      links.push({ harness, path: linkPath, target, action: "symlinked" });
      writes.push({ path: linkPath, target, action: "symlinked" });
      continue;
    }
    if (existing.isSymbolicLink()) {
      const existingTarget = await fsImpl.readlink(linkPath);
      if (sameSymlinkTarget(linkPath, existingTarget, canonicalDir, platform)) {
        links.push({ harness, path: linkPath, target: existingTarget, action: "unchanged" });
        continue;
      }
      await fsImpl.unlink(linkPath);
      await fsImpl.symlink(target, linkPath, symlinkType);
      links.push({ harness, path: linkPath, target, action: "relinked" });
      writes.push({ path: linkPath, target, action: "relinked" });
      continue;
    }
    const warning = `${linkPath} already exists and is not a symlink; left untouched.`;
    warnings.push(warning);
    links.push({ harness, path: linkPath, target, action: "skipped", warning });
  }

  return {
    ok: true,
    skipped: false,
    dryRun: false,
    skill: SKILL_NAME,
    canonicalDir,
    canonicalFile,
    links,
    writes,
    warnings,
  };
}

/**
 * Remove Orrery skill symlinks for the selected Harnesses. Only symlinks that
 * point to `~/.agents/skills/orrery-workflow` are removed; if no known Harness
 * still links to the canonical directory afterwards, the canonical directory is
 * cleaned up as well.
 */
export async function removeSkills({
  harnesses = [],
  env = process.env,
  platform = process.platform,
  dryRun = false,
  fs: fsOverrides = null,
} = {}) {
  const fsImpl = { ...defaultFs(), ...(fsOverrides ?? {}) };
  const canonicalDir = canonicalSkillDir({ env, platform });
  const uniqueIds = [...new Set(harnesses)];
  const targets = [];

  if (canonicalDir !== null) {
    for (const id of uniqueIds) {
      const linkPath = harnessSkillDir(id, { env, platform });
      if (linkPath === null) continue;
      targets.push({ harness: id, path: linkPath });
    }
  }

  if (canonicalDir === null || targets.length === 0) {
    return {
      ok: true,
      skipped: true,
      dryRun,
      skill: SKILL_NAME,
      canonicalDir,
      canonicalAction: "unchanged",
      links: [],
      warnings: [],
    };
  }

  const links = [];
  const warnings = [];
  const removedHarnesses = new Set();

  for (const { harness, path: linkPath } of targets) {
    if (samePath(linkPath, canonicalDir, platform)) continue;
    const existing = await safeLstat(fsImpl, linkPath);
    if (existing === null) continue;
    if (!existing.isSymbolicLink()) {
      const warning = `${linkPath} is not a symlink; left untouched.`;
      warnings.push(warning);
      links.push({ harness, path: linkPath, action: "skipped", warning });
      continue;
    }
    const existingTarget = await fsImpl.readlink(linkPath);
    if (!sameSymlinkTarget(linkPath, existingTarget, canonicalDir, platform)) {
      const warning = `${linkPath} points outside ${canonicalDir}; left untouched.`;
      warnings.push(warning);
      links.push({ harness, path: linkPath, action: "skipped", warning });
      continue;
    }
    removedHarnesses.add(harness);
    if (dryRun) {
      links.push({ harness, path: linkPath, action: "would-remove" });
    } else {
      await fsImpl.unlink(linkPath);
      links.push({ harness, path: linkPath, action: "removed" });
    }
  }

  let remainingLinks = 0;
  for (const id of SKILL_HARNESS_IDS) {
    if (removedHarnesses.has(id)) continue;
    const linkPath = harnessSkillDir(id, { env, platform });
    if (linkPath === null || samePath(linkPath, canonicalDir, platform)) continue;
    const existing = await safeLstat(fsImpl, linkPath);
    if (existing === null || !existing.isSymbolicLink()) continue;
    const existingTarget = await fsImpl.readlink(linkPath);
    if (sameSymlinkTarget(linkPath, existingTarget, canonicalDir, platform)) {
      remainingLinks += 1;
    }
  }

  let canonicalAction = "unchanged";
  const canonicalStats = await safeLstat(fsImpl, canonicalDir);
  if (canonicalStats !== null) {
    if (remainingLinks > 0) {
      canonicalAction = "kept";
    } else if (dryRun) {
      canonicalAction = "would-remove";
    } else {
      await fsImpl.rm(canonicalDir, { recursive: true, force: true });
      canonicalAction = "removed";
    }
  }

  return {
    ok: true,
    skipped: false,
    dryRun,
    skill: SKILL_NAME,
    canonicalDir,
    canonicalAction,
    links,
    warnings,
  };
}
