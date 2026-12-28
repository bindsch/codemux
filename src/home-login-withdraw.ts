// Takes the operator's login out of a home that an earlier launch put it
// into. A caller-owned home (`--harness-home`) can be used first with the
// operator's login and then with a provider override or a key; such a launch
// must not reach the login through what the earlier one left. Only an entry
// that the record names is removed. Whatever else is there can be the
// caller's own, so it stays, and it refuses the launch when it is, or can
// be, the operator's login.

import { lstatSync, readlinkSync, realpathSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { readFileBytesBounded, readUtf8FileBounded } from "./file-io.js";
import { removePrivateFile, writePrivateFile } from "./private-write.js";
import { UsageRefusalError } from "./validation.js";

/** In a caller-owned home, names the login links and login copies codemux made there. */
export const LOGIN_LINK_RECORD = ".codemux-login-links";
const RECORD_NOTE = "codemux wrote this file: it names the login links and login copies codemux made in this home, so that a launch without the login can remove them";

/** Identifies an entry: a symlink by its target; a file by its inode and
 * birth time, which writing to it in place does not change. */
function identity(path: string): string | null {
  let stat;
  // A parent that is a file means there is nothing at this place.
  try { stat = lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return null; }
  if (stat === undefined) return null;
  return stat.isSymbolicLink() ? `link:${readlinkSync(path)}` : `file:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** The recorded entries, or null when the entry at the record's place is not
 * a record codemux wrote. */
function readRecord(home: string): Record<string, string> | null {
  const path = join(home, LOGIN_LINK_RECORD);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return {};
  try {
    const value = JSON.parse(readFileBytesBounded(path, { maxBytes: 64 * 1024, label: "login link record", noFollow: true }).toString("utf8")) as
      { codemux?: unknown; links?: unknown };
    if (value?.codemux !== RECORD_NOTE || value.links === null || typeof value.links !== "object") return null;
    return Object.fromEntries(Object.entries(value.links as object).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return null; }
}

/** Sets what the record says about `relative`; null takes it out. An entry
 * of the caller's own at the record's place stays, and nothing is recorded. */
function setRecorded(home: string, relative: string, value: string | null): void {
  const links = readRecord(home);
  if (links === null || (links[relative] ?? null) === value) return;
  if (value === null) delete links[relative];
  else links[relative] = value;
  if (Object.keys(links).length === 0) removePrivateFile(home, LOGIN_LINK_RECORD);
  else writePrivateFile(home, LOGIN_LINK_RECORD, `${JSON.stringify({ codemux: RECORD_NOTE, links })}\n`);
}

/** Runs `make`, which links or copies the operator's login to
 * `<home>/<relative>`, and records the entry when codemux made it. An entry
 * that `make` found and left as it was is not recorded: codemux did not make
 * it. With `replaces`, `make` writes a new file over whatever is there. The
 * new file is recorded unless it took the place of an entry that the record
 * does not name. */
export function recordLogin(home: string, relative: string, make: () => void, replaces = false): void {
  const path = join(home, relative);
  const before = identity(path);
  const named = before !== null && readRecord(home)?.[relative] === before;
  make();
  const after = identity(path);
  if (named && after === before) return;
  const made = after !== null && after !== before && (!replaces || before === null || named);
  setRecorded(home, relative, made ? after : null);
}

function status(path: string): BigIntStats | undefined {
  try { return statSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
}

/** Whether `path` leads to `source`: as a symlink that names it, also while
 * it is absent, through links, or as another name of the same file. */
function leadsTo(path: string, source: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === source) return true;
  const left = status(path), right = status(source);
  return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

/** Whether `<home>/<relative>` lies in the home's own directories. A parent
 * that is a link would make a removal act outside the home. */
function insideHome(home: string, relative: string): boolean {
  try { return realpathSync(dirname(join(home, relative))) === join(realpathSync(home), dirname(relative)); } catch { return false; }
}

export function refuseExposedLogin(path: string, what: string, remedy: string = NOT_RECORDED): never {
  throw new UsageRefusalError(
    `cannot use this home without the operator's login: ${path} ${what}, so the launch could still reach that login. ${remedy}`);
}

const NOT_RECORDED = "codemux has no record of making this entry, so it does not delete it. " +
  "It may come from an earlier codemux version. Delete it by hand, or use another home";

/** How codemux puts a login into a home: a symlink to it, a second name of
 * it, or a copy without the refresh token. */
export type LoginEntryKind = "symlink" | "hardlink" | "copy";

/** Removes the login entry that codemux made at `<home>/<relative>` from
 * `source`: only the one the record names, unchanged since. The operator's
 * login is never changed. These refuse the launch with their path: an
 * unrecorded entry that leads to `source`; an unrecorded file with the form
 * of codemux's copy (`isCopy`); a recorded place that holds another entry
 * now (a harness that replaces its login file leaves a rotated login
 * there); and a recorded hard link that is the last name of a login the
 * operator has replaced since. Any other entry is the caller's own and stays. */
export function withdrawLogin(home: string, relative: string, source: string, kind: LoginEntryKind, isCopy?: (text: string) => boolean): void {
  const path = join(home, relative);
  const now = identity(path);
  if (now === null) { setRecorded(home, relative, null); return; }
  const recorded = readRecord(home)?.[relative];
  if (recorded !== undefined) {
    if (recorded !== now || !insideHome(home, relative)) {
      refuseExposedLogin(path, "is at a place where codemux put the operator's login, and is not the entry codemux made",
        `Delete it by hand; if it is your own, delete ${join(home, LOGIN_LINK_RECORD)} instead`);
    }
    if (kind === "hardlink" && lstatSync(path, { bigint: true }).nlink <= 1n) {
      refuseExposedLogin(path, `is the login an earlier launch linked, and ${source} is another file now`,
        "It is the last name of that login, so codemux does not delete it. Delete it by hand, or use another home");
    }
    unlinkSync(path);
    setRecorded(home, relative, null);
    return;
  }
  if (leadsTo(path, source)) refuseExposedLogin(path, `leads to ${source}`);
  if (isCopy !== undefined && holdsCopy(path, isCopy)) refuseExposedLogin(path, "has the form of codemux's own copy of that login");
}

function holdsCopy(path: string, isCopy: (text: string) => boolean): boolean {
  try { return isCopy(readUtf8FileBounded(path, { maxBytes: 1024 * 1024, label: "private login copy", noFollow: true })); }
  catch { return false; }
}
