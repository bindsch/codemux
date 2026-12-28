/**
 * The check codemux makes before it lists, removes, writes or links
 * anything inside a directory that a sandboxed child could write.
 *
 * A private home is writable by the harness that ran in it. Codemux opens
 * it again on a later turn or a resume, from outside the sandbox. A child
 * could have replaced a directory in it with a link to any directory of
 * the same user, and a listing, an unlink or a write by path would then
 * land there, outside the sandbox. So each directory codemux goes through
 * must be a real directory (never a link) owned by this user, checked with
 * lstat before the first operation in it.
 */
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { OpenDirectory } from "./nofollow-tree.js";
import { tightenUnreadableDirectory } from "./unreadable-directory.js";

/** A directory as it was when it was checked. */
export interface DirectoryIdentity { dev: number; ino: number }

/** Refuses unless `path` is a real directory of this user; `what` names
 * it in the refusal ("the session's private Kimi home"). */
export function assertOwnDirectory(path: string, what: string): DirectoryIdentity {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${what} ${path} is not a real directory (it is missing, a symlink, or another file type); ` +
      "codemux lists and changes nothing through it");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`${what} ${path} belongs to another user; codemux lists and changes nothing in it`);
  }
  return { dev: stat.dev, ino: stat.ino };
}

/** Creates the directory `path` with mode 0700 unless the name exists.
 * There is no check before the mkdir: of two launches that create the
 * same directory at once, the second gets EEXIST, and that is not an
 * error here. mkdir never follows a link at the last component, so the
 * caller's check of `path` afterward decides what the name is. */
export function makeDirectoryIfAbsent(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Creates the directory `path` with mode 0700 exactly, whatever the umask,
 * and throws EEXIST when the name exists. With `recursive`, missing parents
 * are created the same way, and a directory that exists already is accepted
 * and keeps its mode. The mode is set by the mkdir
 * itself: a chmod by path after it would follow a link put in the
 * directory's place in between and change the mode of the link's target.
 * The umask is restored in the same synchronous stretch. */
export function makePrivateDirectory(path: string, recursive = false): void {
  const before = process.umask(0o077);
  try { mkdirSync(path, { mode: 0o700, recursive }); } finally { process.umask(before); }
}

/** Sets mode 0700 on a directory of this user through an open descriptor,
 * so a link in its place is refused (ELOOP or ENOTDIR), never followed. A
 * directory that has the mode already is not opened. One this user cannot
 * read (mode 0300) cannot be opened so, and is repaired without following a
 * link either (src/unreadable-directory.ts). */
export function tightenOwnDirectory(path: string): void {
  if ((lstatSync(path).mode & 0o7777) === 0o700) return;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    return tightenUnreadableDirectory(path);
  }
  try { fchmodSync(fd, 0o700); } finally { closeSync(fd); }
}

/** Why a walk below a root stopped: the component, and what it was. */
export class DirectoryWalkRefusal extends Error {
  constructor(readonly path: string, readonly kind: "not-directory" | "another-user" | "changed", detail: string) { super(detail); }
}

/**
 * Walks `root/parts...` with no lookup passing through a link, and returns
 * the path, or null when a component is missing and `create` is false. A
 * missing component is otherwise created with mode 0700. Each component is
 * created and opened from the open directory above it, never by its full
 * path, so a link put at a component already passed changes nothing that is
 * created (src/nofollow-tree.ts). Before the path is returned every
 * component must still be the directory that was opened, because the caller
 * uses the path by name. `afterComponent` is called after each component
 * is opened (tests swap a component there).
 */
export function walkOwnDirectories(root: string, parts: readonly string[], create: boolean, afterComponent?: (path: string) => void): string | null {
  const opened: OpenDirectory[] = [];
  try {
    let at = root;
    try {
      opened.push(OpenDirectory.open(root));
      for (const part of parts) {
        at = join(at, part);
        const above = opened.at(-1)!;
        let next: OpenDirectory;
        if (create) next = above.ensure(part);
        else {
          try { next = above.child(part); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
        }
        opened.push(next);
        afterComponent?.(at);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new DirectoryWalkRefusal(at, detail.endsWith("belongs to another user") ? "another-user" : "not-directory", detail);
    }
    for (const directory of opened) {
      if (!directory.isAt(directory.path)) throw new DirectoryWalkRefusal(directory.path, "changed", "it changed while it was being checked");
    }
    return at;
  } finally {
    for (const directory of opened) directory.close();
  }
}

/** The directory `root/parts...`, each component a real directory of this
 * user (walkOwnDirectories). A missing component is created with mode 0700. */
export function ownDirectoryUnder(root: string, parts: readonly string[], what: string, afterComponent?: (path: string) => void): string {
  assertOwnDirectory(root, what);
  try {
    return walkOwnDirectories(root, parts, true, afterComponent) as string;
  } catch (error) {
    if (!(error instanceof DirectoryWalkRefusal)) throw error;
    throw new Error(error.kind === "another-user"
      ? `${what} ${error.path} belongs to another user; codemux lists and changes nothing in it`
      : `${what} ${error.path} is not a real directory (it is missing, a symlink, another file type, or it changed while it was being checked); ` +
        "codemux lists and changes nothing through it");
  }
}

/** Refuses unless `path` is still the directory `seen` describes: entries
 * listed by path are only changed while their directory is the one that
 * was checked. */
export function assertDirectoryUnchanged(path: string, seen: DirectoryIdentity, what: string): void {
  const now = assertOwnDirectory(path, what);
  if (now.dev !== seen.dev || now.ino !== seen.ino) {
    throw new Error(`${what} ${path} changed while it was being checked; codemux changes nothing in it`);
  }
}
