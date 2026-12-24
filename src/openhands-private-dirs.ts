/**
 * Directory checks for what codemux writes into an OpenHands private home.
 *
 * A session's private home is writable by the harness: the turn child runs
 * with it as HOME. Codemux writes into it again before every later turn,
 * from outside the sandbox. A turn could replace `.openhands`, or any
 * directory below it, with a link to another directory of the same user,
 * and the next turn's unlink or write would then land outside the home.
 * So every directory on the way to a file codemux writes or removes is
 * checked first, on every turn: it must be a real directory, not a link,
 * and owned by this user.
 */

import { lstatSync } from "node:fs";
import { DirectoryWalkRefusal, walkOwnDirectories } from "./own-directory.js";

/** Refuses unless `path` is a real directory (never a link) of this user. */
export function assertOwnDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`the openhands private home holds something other than a real directory at ${path}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`the openhands private home directory ${path} belongs to another user`);
  }
}

/**
 * The directory `root/parts...`, each component a real directory of this
 * user. A missing component is created (mode 0700) when `create` is set;
 * otherwise the walk stops there and null is returned. No lookup passes
 * through a link, and the path is returned only while every component is
 * still the directory that was opened (own-directory.ts walkOwnDirectories).
 */
export function ownDirectoryUnder(root: string, parts: readonly string[], create = true, afterComponent?: (path: string) => void): string | null {
  assertOwnDirectory(root);
  try {
    return walkOwnDirectories(root, parts, create, afterComponent);
  } catch (error) {
    if (!(error instanceof DirectoryWalkRefusal)) throw error;
    throw new Error(error.kind === "another-user"
      ? `the openhands private home directory ${error.path} belongs to another user`
      : `the openhands private home holds something other than a real directory at ${error.path}`);
  }
}
