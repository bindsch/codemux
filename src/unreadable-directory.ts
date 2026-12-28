/**
 * Sets mode 0700 on a directory of this user that this user cannot read
 * (mode 0300, 0100 or 0). `open` for reading fails on it, so there is no
 * descriptor for `fchmod`. A `chmod` by path would follow a link put in the
 * directory's place, so each platform gets its own call that does not:
 *
 * - macOS: `lchmod`, which changes a link itself and never its target.
 * - Linux: `open` with O_PATH needs no permission on the directory and
 *   refuses a link (O_NOFOLLOW with O_DIRECTORY). `fchmod` does not take
 *   such a descriptor; `chmod` of its `/proc/self/fd` name does, and that
 *   name is the opened directory whatever the path is now.
 */
import fs from "node:fs";
import { UsageRefusalError } from "./validation.js";

/** Linux's O_PATH, which node:fs does not export. The value is that of every
 * architecture Bun runs on. */
const O_PATH = 0o10000000;

export function tightenUnreadableDirectory(path: string): void {
  try {
    if (process.platform === "darwin") fs.lchmodSync(path, 0o700);
    else if (process.platform === "linux") {
      const fd = fs.openSync(path, O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.chmodSync(`/proc/self/fd/${fd}`, 0o700); } finally { fs.closeSync(fd); }
    }
  } catch { /* the check below decides */ }
  const stat = fs.lstatSync(path);
  if (stat.isDirectory() && (stat.mode & 0o7777) === 0o700) return;
  throw new UsageRefusalError(
    `the directory ${path} cannot be read by its owner, and codemux could not set its mode to 0700; ` +
    `if it is yours, run: chmod 700 '${path.replaceAll("'", "'\\''")}'`);
}
