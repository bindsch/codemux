/** How codemux creates a directory inside a home that a sandboxed child
 * could write. */
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync } from "node:fs";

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
 * directory that has the mode already is not opened. */
export function tightenOwnDirectory(path: string): void {
  if ((lstatSync(path).mode & 0o7777) === 0o700) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fchmodSync(fd, 0o700); } finally { closeSync(fd); }
}
