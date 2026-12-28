// The path checks of a caller-owned harness home (harness-home.ts): each
// directory is a real one of this user, without a link in its path, and the
// home is separate from the working directory and the real harness homes.
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { scodeDefaultBlockedPaths } from "../launch/scode-default-blocks.js";
import { makePrivateDirectory, tightenOwnDirectory } from "../own-directory.js";
import { UsageRefusalError } from "../validation.js";
import { canonicalSandboxBlockPath } from "./registry/format.js";

export function refuse(reason: string): never {
  throw new UsageRefusalError(`--harness-home ${reason}`);
}

export function info(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Whether something is known to be at `path`. */
export function present(path: string): boolean {
  try { return info(path) !== null; } catch { return false; }
}

export function owned(stat: Stats): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

/** The canonical path of a directory. macOS resolves a directory's own path
 * only when the directory is readable; one that is not (mode 0300, which
 * privateDirectory repairs) is named through its parent. */
function resolvedDirectory(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES" || dirname(path) === path) throw error;
    return join(realpathSync(dirname(path)), basename(path));
  }
}

/** Resolve absent descendants without accepting a symlink in their path. */
export function checkedPath(path: string): string {
  const stat = info(path);
  if (stat !== null) {
    if (stat.isSymbolicLink()) refuse("must not contain a symlink");
    if (!stat.isDirectory()) refuse("must be a directory");
    const canonical = resolvedDirectory(path);
    if (canonical !== path) refuse("must use a canonical path without symlink ancestors");
    return canonical;
  }
  const parent = dirname(path);
  if (parent === path) refuse("has no existing directory ancestor");
  return join(checkedPath(parent), relative(parent, path));
}

function inside(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

/** Validation does not create directories. Resume and print use this same spelling.
 * scode's default blocks refuse too: an allow beneath one reopens it (M2). */
export function validateHarnessHome(path: string, cwd: string, blockedPaths: readonly string[],
  sandboxDefaults: readonly string[] = scodeDefaultBlockedPaths()): string {
  if (!isAbsolute(path) || path.trim() !== path || path.includes("\0")) {
    refuse("must be an absolute, unpadded directory path");
  }
  const canonical = checkedPath(resolve(path));
  const stat = info(canonical);
  if (stat !== null && !owned(stat)) refuse("must be owned by the invoking user");
  const roots = [realpathSync(cwd), ...blockedPaths];
  for (const root of roots) {
    // An ancestor would grant access to the same forbidden tree through scode.
    const resolved = info(root) === null ? resolve(root) : realpathSync(root);
    if (inside(canonical, resolved) || inside(resolved, canonical)) {
      refuse("must be separate from the working directory and real harness homes");
    }
  }
  for (const root of sandboxDefaults) {
    const resolved = canonicalSandboxBlockPath(root);
    if (inside(canonical, resolved) || inside(resolved, canonical)) {
      refuse(`must not overlap scode's default-blocked path ${resolved}`);
    }
  }
  return canonical;
}

export function privateDirectory(path: string): void {
  checkedPath(path);
  const before = info(path);
  if (before === null) makePrivateDirectory(path, true);
  const stat = info(path);
  if (stat === null || !stat.isDirectory() || !owned(stat)) {
    refuse("requires an owned directory without symlinks");
  }
  tightenOwnDirectory(path);
  checkedPath(path);
}
