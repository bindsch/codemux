/**
 * Harness versions codemux has read, one small file per program. The name is
 * a digest of the program's file identity, so an upgrade is a new name and an
 * old answer is never found for it.
 *
 * A file can stay the same while the program behind it changes: a script, or
 * a version manager that starts the release a directory asks for. Only a
 * large file with the harness's own name is taken for the program itself.
 * For any other the whole environment and the working directory are part of
 * the name too, so such an answer serves only the same call again, and only
 * while it is fresh.
 */

import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { codemuxStateDir } from "./call-log.js";
import { upkeep } from "./upkeep.js";

/** After this a stored version is checked again, beside the agent. */
export const VERSION_FRESH_MS = 10 * 60_000;
const VERSION_KEPT_MS = 30 * 24 * 60 * 60_000;
const PROGRAM_BYTES = 10_000_000n;

export interface VersionQuestion {
  binary: string;
  /** The harness's command name. */
  binaryName: string;
  args: readonly string[];
  workdir: string;
  environment: Record<string, string>;
}

/** Null when the file cannot be inspected or there is no state directory. */
export function versionStorePath(question: VersionQuestion): string | null {
  try {
    const stat = statSync(question.binary, { bigint: true });
    const digest = createHash("sha256");
    const add = (...parts: unknown[]): void => { for (const part of parts) digest.update(`${String(part)}\0`); };
    add(question.binary, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, ...question.args);
    const program = stat.size >= PROGRAM_BYTES && basename(question.binary).startsWith(question.binaryName);
    if (!program) {
      add(question.workdir);
      for (const name of Object.keys(question.environment).sort()) add(name, question.environment[name]);
    }
    return join(codemuxStateDir(), "versions", `${program ? "program" : "call"}-${digest.digest("hex").slice(0, 40)}`);
  } catch { return null; }
}

/** Whether the file belongs to the program itself, so that an upgrade always
 * ends it. Behind a script the program can have changed since. */
export const isProgramVersion = (path: string | null): boolean => path !== null && basename(path).startsWith("program-");

/** Whether only this user can have written it. The state directory can lie in
 * a shared one (CODEMUX_CALL_LOG), and a planted version would pass as read. */
function ownOnly(path: string): boolean {
  const stat = lstatSync(path);
  return !stat.isSymbolicLink() && stat.uid === (process.getuid?.() ?? stat.uid) && (stat.mode & 0o022) === 0;
}

export function storedVersion(path: string | null): { version: string; fresh: boolean } | null {
  if (path === null) return null;
  try {
    if (!ownOnly(dirname(path)) || !ownOnly(path)) return null;
    const version = readFileSync(path, "utf8");
    if (!/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return null;
    // Whole milliseconds: a file's time is finer than the clock, and one
    // written just now would seem to come from the future.
    const age = Date.now() - Math.floor(statSync(path).mtimeMs);
    return { version, fresh: age >= 0 && age < VERSION_FRESH_MS };
  } catch { return null; }
}

/** An upgraded harness, or another directory for a small script, has a new
 * file, so the old ones are removed. */
function removeOldVersions(directory: string): void {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name);
    // Many runs store at once: another one may have renamed or removed it.
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat !== undefined && Date.now() - stat.mtimeMs > VERSION_KEPT_MS) rmSync(file, { force: true });
  }
}

/** A version that cannot be stored is read again next time. */
export function storeVersion(path: string | null, version: string): void {
  if (path === null) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!ownOnly(dirname(path))) return;
    const partial = `${path}.${process.pid}-${randomBytes(6).toString("hex")}`;
    writeFileSync(partial, version, { mode: 0o600, flag: "wx" }); // never through a link
    renameSync(partial, path);
    upkeep(() => removeOldVersions(dirname(path)));
  } catch { /* read again next time */ }
}
