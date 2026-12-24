/**
 * The staging-file discipline every rename-published file owes its
 * readers: create exclusively, state the mode on the descriptor, write
 * the whole payload, fsync it, and publish by rename. Two rules live here
 * because two modules share them (the session registry's atomic replace
 * and private file writes, review round 401, items 1 and 6):
 * the open mode is masked by the process umask, so the mode is fchmod'd
 * on the descriptor after the open — the mode is stated whatever the
 * umask is — and a rename without a preceding fsync can publish a torn
 * file after a crash or power loss, which the next reader then has to
 * treat as corrupt.
 */

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";

/** Host seam: tests swap members to observe the fsync-before-rename
 * order, to interleave a directory swap between the staged write and the
 * rename, and to inject failures. The members are captured once, so a
 * spy on the node:fs namespace does not reach them — swap the object. */
export const durableFs = {
  openSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  writeSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
};

/** Remove a staging file this module created, after a failure. The first
 * failure is the one the caller is told about, so a failed removal is
 * not reported. */
function discardStagingSync(path: string): void {
  try { durableFs.unlinkSync(path); } catch { /* Preserve the first failure. */ }
}

const NOFOLLOW = process.platform !== "win32" ? constants.O_NOFOLLOW : 0;
const NONBLOCK = process.platform !== "win32" ? constants.O_NONBLOCK : 0;

/** Open a fresh staging file whose mode is stated, whatever the umask is:
 * O_EXCL refuses anything already at the name, O_NOFOLLOW (asked for)
 * refuses a symlink planted there, and the fchmod on the descriptor puts
 * the mode beyond the umask's reach. Returns the open descriptor. A
 * file whose mode could not be set is removed: no caller has its name
 * in a cleanup path yet. */
export function openStagingSync(path: string, mode: number, noFollow = false): number {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (noFollow ? NOFOLLOW : 0);
  const fd = durableFs.openSync(path, flags, mode);
  try {
    durableFs.fchmodSync(fd, mode);
  } catch (error) {
    // Ownership transfers only after the mode is set. Preserve that failure
    // even if closing the descriptor also fails.
    try { durableFs.closeSync(fd); } catch { /* Preserve the permission error. */ }
    discardStagingSync(path);
    throw error;
  }
  return fd;
}

/** Write the whole payload and flush it to disk on an open descriptor:
 * a single `write` may write part of a large payload, and without the
 * fsync a crash after the rename can leave an empty or torn file. */
export function writeAndFlushSync(fd: number, payload: string | Uint8Array): void {
  durableFs.writeFileSync(fd, payload);
  durableFs.fsyncSync(fd);
}

/** The whole discipline in one call for a caller that publishes right
 * after: stage exclusively, state the mode, write, fsync, close. The
 * rename stays with the caller, where its own revalidation belongs. A
 * failed write, fsync or close removes the staging file, so a caller
 * that never reaches its rename leaves nothing behind. */
export function stageExclusiveSync(
  path: string,
  bytes: string | Uint8Array,
  mode: number,
  noFollow = false
): void {
  const fd = openStagingSync(path, mode, noFollow);
  try {
    try {
      writeAndFlushSync(fd, bytes);
    } finally {
      durableFs.closeSync(fd);
    }
  } catch (error) {
    discardStagingSync(path);
    throw error;
  }
}

/** Write or replace a file codemux owns in place, with its mode stated on
 * the descriptor: O_NOFOLLOW refuses a symlink planted at the name (a
 * profile file the run rewrites, such as kimi's agent file). The file is
 * truncated only after it is known to be a regular file with one name. A
 * file with a second name (a hard link, which O_NOFOLLOW does not stop)
 * could be an operator's file that a sandboxed child linked into a home
 * it can write: the name is removed and a new file is created in its
 * place, so the other name keeps its content and its mode (review 29).
 * The first open is non-blocking: a FIFO planted at the name would
 * otherwise block the open until a reader appears, before the type check
 * runs. A FIFO with no reader fails the open with ENXIO and is replaced
 * like any other entry that is not a regular file.
 * Not atomic: for a reader that must never see a partial file, stage and
 * rename instead. */
export function writeOwnedSync(path: string, bytes: string | Uint8Array, mode: number): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | NOFOLLOW;
  let fd: number;
  try { fd = durableFs.openSync(path, flags | NONBLOCK, mode); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENXIO") throw error;
    durableFs.unlinkSync(path);
    fd = durableFs.openSync(path, flags | constants.O_EXCL, mode);
  }
  try {
    const stat = durableFs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      durableFs.closeSync(fd);
      fd = -1;
      durableFs.unlinkSync(path);
      fd = durableFs.openSync(path, flags | constants.O_EXCL, mode);
    } else durableFs.ftruncateSync(fd, 0);
    durableFs.fchmodSync(fd, mode);
    durableFs.writeFileSync(fd, bytes);
  } finally {
    if (fd !== -1) durableFs.closeSync(fd);
  }
}

/** Publish a staged file by rename: atomic on POSIX, so a reader sees
 * either the old file or the whole new one. Through the seam, so a test
 * can prove the fsync happened first. */
export function renameIntoPlaceSync(from: string, to: string): void {
  durableFs.renameSync(from, to);
}
