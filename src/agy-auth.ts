import {
  closeSync, existsSync, fchmodSync, lstatSync, openSync, readlinkSync,
  realpathSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { readFileBytesBounded } from "./file-io.js";
import { openLoginParents, refuseExposedLogin, withdrawLogin } from "./home-login-withdraw.js";
import { NATIVE_LOGIN_PATHS, nativeLoginPaths } from "./native-login-paths.js";
import { makePrivateDirectory } from "./own-directory.js";
import { UsageRefusalError } from "./validation.js";

export const AGY_NATIVE_PATHS = NATIVE_LOGIN_PATHS;
export const AGY_FILE_TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token";
/** The file agy 1.6 looks for to select its sign-in method. It is empty:
 * its presence alone says the account is signed in through the session
 * agy shares with the Antigravity desktop app, whose token is in the login
 * keychain. Without it agy 1.6.4 never reads that token; it logs "Unknown
 * auth method" and fails with "authentication required". */
export const AGY_UNIFIED_SESSION_MARKER = ".gemini/antigravity-unified-session";
/** In a caller-owned home, names the marker file codemux itself made there. */
export const AGY_UNIFIED_SESSION_RECORD = ".gemini/.codemux-antigravity-unified-session";

/** Who owns a private agy home: codemux (session, run and probe homes), or
 * the caller (`--harness-home`), where codemux deletes only what it can
 * show it made. */
export type AgyHomeOwner = "codemux" | "caller";

/** Create the directories between `home` and a link's place one level at a
 * time, never through a symlink. A persistent session home is writable by
 * its sandboxed child, which could replace `Library` or
 * `.gemini/antigravity-cli` with a symlink; a recursive mkdir followed it
 * and codemux then created the login link outside the home (review round
 * 5). Any existing component that is not a real directory refuses. */
export function ensureAgyLinkParent(home: string, relative: string): void {
  // The home itself is the caller's trusted root; only what lies under it
  // can have been replaced by the child.
  makePrivateDirectory(home, true);
  let current = home;
  for (const part of dirname(relative).split(sep).filter((name) => name !== "" && name !== ".")) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) {
      try {
        makePrivateDirectory(current);
        continue;
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (!lstatSync(current).isDirectory()) {
      throw new UsageRefusalError(
        `cannot link the agy login: ${current} is a symbolic link or a file where the home needs its own directory; ` +
        "codemux never follows or replaces it; remove it or use another home");
    }
  }
}

function replaceEmptyDirectory(to: string, from: string): boolean {
  if (!lstatSync(to).isDirectory()) return false;
  try { rmdirSync(to); } catch { return false; }
  try { symlinkSync(from, to); return true; }
  catch {
    // Put the empty directory back: the home is left as it was found.
    try { makePrivateDirectory(to); } catch { /* the caller reports the missing entry */ }
    return false;
  }
}

function sameTarget(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right); } catch { return false; }
}

/** Whether the symlink at `to` is the login link for `from`, as the first
 * link judges an entry already there (linkAgyLogin). The link names `from`
 * itself, or, for the two keychain paths only, the same directory or file
 * under another spelling of the home: the keychain link codemux makes for
 * every private home names the account home from the password database
 * (darwin-keychain-home.ts), which need not be spelled like `$HOME`. A
 * token link must name the source path itself, so it follows the source
 * when that is retargeted. False when `to` is not a symlink. */
export function agyLoginLinkMatches(to: string, from: string, relative: string): boolean {
  let target: string;
  try { target = readlinkSync(to); } catch { return false; }
  return resolve(dirname(to), target) === resolve(from) ||
    ((AGY_NATIVE_PATHS as readonly string[]).includes(relative) && sameTarget(to, from));
}

/** The token's place in a home holds codemux's link to the operator's token
 * or nothing, whether or not the operator has a token now. A reused
 * `--harness-home` or a resumed session home may hold a token file of its
 * own from an earlier use; with no operator token to link, nothing else
 * would look at that place, and agy would sign in with the leftover
 * (review agy6). Codemux never deletes it: the launch is refused. */
export function assertNoForeignAgyToken(home: string, source: string): void {
  const to = join(home, AGY_FILE_TOKEN);
  // Each parent is the home's own directory or absent: lstat on the token
  // alone would follow a `.gemini` that became a link out of the home and
  // report "nothing there" for a place agy would then use (final review).
  let current = home;
  for (const part of dirname(AGY_FILE_TOKEN).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return;
    if (!stat.isDirectory()) {
      throw new UsageRefusalError(
        `cannot use the agy home: ${current} is a symbolic link or a file where the home needs its own directory; ` +
        "codemux never follows or replaces it; remove it or use another home");
    }
  }
  if (lstatSync(to, { throwIfNoEntry: false }) === undefined || agyLoginLinkMatches(to, join(source, AGY_FILE_TOKEN), AGY_FILE_TOKEN)) return;
  throw new UsageRefusalError(
    `cannot use the agy home: it holds its own entry at ${to}, where only the link to the operator's sign-in belongs, ` +
    `and ${join(source, AGY_FILE_TOKEN)} does not exist now; codemux never deletes it; move it away or use another home`);
}

/** Whether agy's token path may be granted to a sandbox: only a regular
 * file, after following links. The grant is recursive, so a directory at
 * that path, or a link to one, would hand the sandbox a whole tree. False
 * when nothing is there (a dangling link included: nothing is granted);
 * a path that resolves to anything but a regular file refuses the launch. */
export function agyTokenGrantable(token: string): boolean {
  const refuse = (what: string): never => {
    throw new UsageRefusalError(
      `agy's sign-in token path ${token} ${what}; ` +
      "codemux grants the sandbox that one file only; remove what is there or run with --sandbox-no-login-store");
  };
  let stat;
  try { stat = statSync(token, { throwIfNoEntry: false }); }
  catch (error) {
    // A link that loops, a parent that is not a directory, or one that
    // cannot be searched: a refusal with the path, not a raw Node error.
    return refuse(`cannot be examined (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (stat === undefined) return false;
  if (!stat.isFile()) return refuse("is not a regular file (a directory, or a link to one)");
  // A link is followed (a nested codemux home links its token to the
  // operator's), but only to a file with the agy token's name: the grant
  // is read-write, and a link to any other file would hand that file over.
  let resolved: string;
  try { resolved = realpathSync(token); }
  catch (error) { return refuse(`cannot be examined (${(error as NodeJS.ErrnoException).code ?? "error"})`); }
  // By file name only: `~/.gemini` or `antigravity-cli` may itself be a link
  // to a directory of another name (a dotfiles checkout).
  if (basename(resolved) !== basename(AGY_FILE_TOKEN)) return refuse(`is a link to ${resolved}, which is not an agy token file`);
  return true;
}

/** Share paths, never read credentials or alter the user's native store.
 * Security.framework expands preference and login paths relative to HOME.
 * agy remains the sole reader and writer of its own native login item.
 * An entry already at a link's place is never deleted or replaced: the
 * same link passes, anything else is a refusal that names the path. */
export function linkAgyLogin(home: string, source: string, platform = process.platform, owner: AgyHomeOwner = "codemux"): void {
  for (const relative of [...(platform === "darwin" ? AGY_NATIVE_PATHS : []), AGY_FILE_TOKEN]) {
    const from = join(source, relative);
    if (!existsSync(from)) {
      if (relative === AGY_FILE_TOKEN) assertNoForeignAgyToken(home, source);
      continue;
    }
    const to = join(home, relative);
    ensureAgyLinkParent(home, relative);
    try { symlinkSync(from, to); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // An empty Keychains directory is replaced by the link, as for every
      // other private home (darwin-keychain-home.ts). rmdir removes nothing
      // but an empty directory, so the home's own content is never deleted.
      if (relative === AGY_NATIVE_PATHS[0] && replaceEmptyDirectory(to, from)) continue;
      if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
        throw new UsageRefusalError(
          `cannot link the agy login: the home holds its own file or directory at ${to}, where the link to ${from} belongs; ` +
          "codemux never deletes it; move it away or use another home");
      }
      if (!agyLoginLinkMatches(to, from, relative)) {
        throw new UsageRefusalError(
          `cannot link the agy login: ${to} already links somewhere other than ${from}; codemux never replaces it; remove that link or use another home`);
      }
    }
  }
  mirrorAgyUnifiedSessionMarker(home, source, owner);
}

/** Identifies one file on disk: another file at the same path, or the same
 * file written again, gives another value. */
function fileIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;
}

/** Create a file that must not exist yet, readable by its owner under any
 * umask: agy may open the marker, and a record codemux cannot read later
 * would make its own marker look like the caller's. */
function createOwnFile(path: string, content: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, content);
  } finally { closeSync(fd); }
}

function readOwnMarkerRecord(home: string): string {
  return readFileBytesBounded(join(home, AGY_UNIFIED_SESSION_RECORD), {
    maxBytes: 256, label: "agy sign-in method record", noFollow: true }).toString("utf8");
}

/** The first line of a record. Codemux takes an entry for its own record
 * only when it starts with this line: an empty file, or one that merely
 * looks like three numbers, can be the caller's. */
const RECORD_HEADER = "codemux wrote this file: it names the empty antigravity-unified-session file codemux made beside it, so that codemux may remove that file later";
/** The rest of a record: what fileIdentity writes, or a part of it when a launch ended during the write. */
const RECORD_REST = /^[\d:]*\n?$/;
const isOwnRecord = (text: string): boolean => text.startsWith(`${RECORD_HEADER}\n`) && RECORD_REST.test(text.slice(RECORD_HEADER.length + 1));

/** Record in a caller-owned home that codemux made the marker there. An
 * earlier record is replaced; an entry at its path that is not a record is
 * the caller's and stays. Best effort: without a record codemux only never
 * removes that marker. */
function recordOwnMarker(home: string, marker: string): void {
  const record = join(home, AGY_UNIFIED_SESSION_RECORD);
  try {
    if (lstatSync(record, { throwIfNoEntry: false }) !== undefined) {
      if (!isOwnRecord(readOwnMarkerRecord(home))) return;
      rmSync(record, { force: true });
    }
    createOwnFile(record, `${RECORD_HEADER}\n${fileIdentity(marker)}\n`);
  } catch { /* the marker then counts as the home's own */ }
}

function madeByCodemux(home: string, marker: string): boolean {
  try {
    const record = readOwnMarkerRecord(home), identity = fileIdentity(marker);
    // Version 2.3.3 wrote the identity alone. Such a record counts only when
    // it names this very file; then it is codemux's beyond doubt.
    return record === `${RECORD_HEADER}\n${identity}\n` || record === identity;
  }
  catch { return false; }
}

/** The operator has no marker: nothing may stay at its place in the home,
 * because an entry there selects a sign-in method the operator does not
 * use. Codemux removes only an empty regular file that is its own: any in a
 * home it manages, and in a caller-owned home one that its record names.
 * Anything else refuses the launch and stays. */
function clearUnifiedSessionMarker(home: string, from: string, owner: AgyHomeOwner): void {
  const to = join(home, AGY_UNIFIED_SESSION_MARKER);
  const left = lstatSync(to, { throwIfNoEntry: false });
  if (left === undefined) return;
  // Checked before the removal, so it never happens outside the home.
  ensureAgyLinkParent(home, AGY_UNIFIED_SESSION_MARKER);
  if (!left.isFile() || left.size !== 0 || (owner === "caller" && !madeByCodemux(home, to))) {
    const why = !left.isFile() || left.size !== 0 ? "it is not the empty file codemux makes there" : "codemux has no record of making it";
    throw new UsageRefusalError(
      `cannot use the agy home: the entry at ${to} selects a sign-in method the operator does not use (${from} is not there), ` +
      `and ${why}, so codemux never deletes it; remove it or use another home`);
  }
  rmSync(to, { force: true });
  if (owner === "caller") rmSync(join(home, AGY_UNIFIED_SESSION_RECORD), { force: true });
}

/** Give a private home the operator's sign-in method (see
 * AGY_UNIFIED_SESSION_MARKER): an empty file of the home's own at the
 * marker's place when the operator's home has one. Only the presence is
 * carried over. The operator's file is never opened, so nothing it may
 * hold in a later agy version is copied, and the home's file is not a
 * link, so the sandboxed child needs no grant outside the home and cannot
 * change the operator's file. A regular file already there (an earlier
 * launch's, or agy's own in a reused home) is kept while the operator has
 * the file; once the operator has none, clearUnifiedSessionMarker decides.
 * With the operator's file present, anything else at that place, a
 * link or a directory, would leave agy without a sign-in method: codemux
 * never writes through it or replaces it, and refuses the launch. */
export function mirrorAgyUnifiedSessionMarker(home: string, source: string, owner: AgyHomeOwner = "codemux"): void {
  const from = join(source, AGY_UNIFIED_SESSION_MARKER);
  let operator;
  try { operator = statSync(from, { throwIfNoEntry: false }); }
  catch (error) {
    // A link that loops or a parent that cannot be searched: a refusal with
    // the path, not a raw Node error (as agyTokenGrantable).
    throw new UsageRefusalError(
      `agy's sign-in method file ${from} cannot be examined (${(error as NodeJS.ErrnoException).code ?? "error"}); remove what is there or sign in to agy again`);
  }
  if (operator?.isFile() !== true) return clearUnifiedSessionMarker(home, from, owner);
  const to = join(home, AGY_UNIFIED_SESSION_MARKER);
  ensureAgyLinkParent(home, AGY_UNIFIED_SESSION_MARKER);
  try { createOwnFile(to, ""); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (lstatSync(to, { throwIfNoEntry: false })?.isFile() === true) return;
    throw new UsageRefusalError(
      `cannot use the agy home: ${to} is a symbolic link or a directory where agy's sign-in method file belongs; ` +
      "codemux never follows or replaces it; remove it or use another home");
  }
  if (owner === "caller") recordOwnMarker(home, to);
}

/** Takes the operator's sign-in out of a home a launch on a provider
 * override reuses: the token link, and the sign-in method file codemux made
 * there with its record. Without that file agy does not look for the
 * session in the login keychain. A later launch without the override makes
 * them again (linkAgyLogin). In a home that is codemux's own, the link is
 * known by its target, and no record is kept. In a caller's home an entry
 * codemux has no record of stays, and refuses the launch when agy would
 * reach the operator's sign-in through it. The Keychains link stays: every private home on macOS has it
 * (darwin-keychain-home.ts). */
export function withdrawAgyLogin(home: string, source: string, owner: AgyHomeOwner): void {
  const token = join(home, AGY_FILE_TOKEN), operatorToken = join(source, AGY_FILE_TOKEN);
  openLoginParents(home, AGY_FILE_TOKEN);
  if (owner === "codemux" && lstatSync(token, { throwIfNoEntry: false })?.isSymbolicLink() === true && readlinkSync(token) === operatorToken) {
    // Checked before the removal, so it never happens outside the home.
    ensureAgyLinkParent(home, AGY_FILE_TOKEN);
    unlinkSync(token);
  }
  withdrawLogin(home, AGY_FILE_TOKEN, operatorToken, "symlink");
  const marker = join(home, AGY_UNIFIED_SESSION_MARKER);
  let left;
  openLoginParents(home, AGY_UNIFIED_SESSION_MARKER);
  try { left = lstatSync(marker, { throwIfNoEntry: false }); }
  catch (error) {
    // A parent that is a file means there is nothing at this place.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return;
    throw error;
  }
  if (left === undefined) return;
  if (left.isFile() && left.size === 0 && (owner === "codemux" || madeByCodemux(home, marker))) {
    // Checked before the removal, so it never happens outside the home.
    ensureAgyLinkParent(home, AGY_UNIFIED_SESSION_MARKER);
    rmSync(marker, { force: true });
    if (owner === "caller") rmSync(join(home, AGY_UNIFIED_SESSION_RECORD), { force: true });
    return;
  }
  // The operator does not use this sign-in method: nothing to reach.
  if (!existsSync(join(source, AGY_UNIFIED_SESSION_MARKER))) return;
  refuseExposedLogin(marker, "selects the sign-in method the operator uses, whose session is in the login keychain");
}

/** Discover native paths; the sandbox grants preferences read-only. */
export function agyLoginPaths(source: string, platform = process.platform): string[] {
  return nativeLoginPaths(source, platform);
}

/** Files codemux 2.0.1 to 2.0.3 kept beside the call log for a private
 * copy of the agy login. Nothing reads them now. */
export const RETIRED_AGY_MIRROR_FILES = [
  "agy-mirror-template.keychain-db",
  "agy-mirror-template.keychain-db.password",
  "agy-mirror-template.keychain-db.lock",
] as const;

/** Remove the retired copy store, by plain unlink of codemux's own regular
 * files. Best effort: a failure leaves an unused file, never a broken run. */
export function removeRetiredAgyMirror(stateDir: string): void {
  for (const name of RETIRED_AGY_MIRROR_FILES) {
    const path = join(stateDir, name);
    try {
      if (lstatSync(path).isFile()) unlinkSync(path);
    } catch {
      // Absent or not removable: nothing depends on it.
    }
  }
}
