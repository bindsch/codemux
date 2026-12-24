/** `session --resume <id> --rebind-cwd` on Qwen Code. Qwen 0.24.0 reads a
 * session only from `<runtime dir>/projects/<directory name>/chats/<id>.jsonl`
 * of the current directory and requires the first record's `cwd` to hash
 * to that directory (chunk-SNPYTKXI.js:36132-36149, 37710-37725). It has
 * no export or import, and its own fork refuses another project's session,
 * so the move is a copy codemux writes (src/session/turn-driver-move.ts):
 * a new file under the same session id in the new directory's project,
 * with the top-level `cwd` of every record that named the old directory
 * set to the new one. Nothing else changes: the records carry no hash of
 * the path, and the project directory's name is the path with every
 * character outside [a-zA-Z0-9] replaced by `-` (chunk-ZYDMQCQP.js:217-220,
 * 802-806). The old file is read and never written. A directory the
 * session was in before still holds the copy it left there: that older
 * file is renamed beside itself (`<id>.jsonl.codemux-stale-<milliseconds>`,
 * a name Qwen does not list) and the new copy takes its place, so a move
 * back never resumes the older history. The side files of a
 * session (`<id>.runtime.json`, `<id>.worktree.json`, `<id>.pr.json`) are
 * not copied. */
import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync } from "node:fs";
import { writeAllSync, type PartialWrite } from "../write-all.js";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";
import { ensureDirectoriesNoFollow } from "../nofollow-tree.js";
import { qwenSessionStrictHomePath } from "../qwen-strict-home.js";
import { QWEN_SESSION_ID_PATTERN } from "./qwen-session.js";
import type { TurnCopyMove } from "./turn-driver-move.js";

const MAX_BYTES = 64 * 1024 * 1024;

/** The directory of one working directory's session files under a Qwen
 * runtime directory. */
export function qwenChatsDir(runtimeDir: string, cwd: string): string {
  return join(runtimeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "chats");
}

/** The path as the harness process names it: the kernel's spelling when
 * the directory exists, else the given one (a moved-away directory). */
function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

/** The session file's text with the working directory replaced. The first
 * record must name the session and a directory; every record whose `cwd`
 * equals the first record's gets the new one. A line that is not a JSON
 * object (a line cut by a stopped process) is kept as it is. */
export function retargetQwenSession(text: string, sessionId: string, cwd: string): string {
  const lines = text.split("\n");
  const first = parseLine(lines[0] ?? "");
  const old = first?.["cwd"];
  if (first === null || first["sessionId"] !== sessionId || typeof old !== "string" || old === "") {
    throw new Error("the session file's first record does not name this session and a directory");
  }
  return lines.map((line) => {
    const record = line === "" ? null : parseLine(line);
    return record !== null && record["cwd"] === old ? JSON.stringify({ ...record, cwd }) : line;
  }).join("\n");
}

function readSession(path: string): string | null {
  try {
    return readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: "Qwen session", noFollow: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Creates the chats directory of the new project and returns it only when
 * it sits where its name says: a link at any component under the runtime
 * directory would send the copy somewhere else. A strict session's runtime
 * directory is writable by the sandboxed harness, so each component is
 * created in the open directory above it and never through a link
 * (src/nofollow-tree.ts): a recursive mkdir would create the rest of the
 * path behind a planted link before any check ran (review 18). The
 * runtime directory itself is the caller's own path and may be a link. */
function chatsDirFor(runtimeDir: string, cwd: string): string {
  const directory = qwenChatsDir(runtimeDir, cwd);
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    ensureDirectoriesNoFollow(realpathSync(runtimeDir), relative(runtimeDir, directory).split(sep));
  } catch (error) {
    throw new Error(`${directory} is not a plain directory under the Qwen runtime directory (${error instanceof Error ? error.message : String(error)})`);
  }
  return directory;
}

/** The suffix of a session file codemux set aside. Qwen lists
 * `<id>.jsonl` names only (SESSION_FILE_PATTERN, 0.24.0). */
export const QWEN_STALE_SUFFIX = ".codemux-stale-";

/** Renames an older copy of a moved session beside itself. A rename back
 * restores it. */
function setAsideQwenSession(path: string): void {
  const stamp = `${path}${QWEN_STALE_SUFFIX}${Date.now()}`;
  let aside = stamp;
  for (let n = 1; lstatSync(aside, { throwIfNoEntry: false }) !== undefined; n += 1) aside = `${stamp}-${n}`;
  renameSync(path, aside);
}

export type QwenCopyOutcome = "copied" | "present" | "absent";

/** Copies session `sessionId` from the project of `from` to the project of
 * `to` inside one runtime directory. "absent": this runtime directory does
 * not hold the session for `from`. "present": the new project already
 * holds exactly this copy (a move that was interrupted after the copy).
 * A different file under the id in the new project is an older copy: the
 * record says the session is in `from`, and a directory the session was
 * in before keeps the file it left (a move from A to B and back to A).
 * That file is renamed beside itself, content unchanged, and the new copy
 * is written; it is never resumed in place of the session (review 21).
 * The new file is written under a temporary name and linked into place,
 * so a reader never sees a partial file and no file is overwritten. */
export function copyQwenSession(options: { sourceRuntimeDir: string; runtimeDir: string; sessionId: string; from: string; to: string;
  /** Test seam: the write of the new file. */ write?: PartialWrite }): QwenCopyOutcome {
  const { sessionId } = options;
  if (!QWEN_SESSION_ID_PATTERN.test(sessionId)) throw new Error("not a Qwen session id");
  const name = `${sessionId}.jsonl`;
  const sources = [...new Set([physical(options.from), resolve(options.from)])]
    .map((directory) => join(qwenChatsDir(options.sourceRuntimeDir, directory), name));
  let text: string | null = null;
  for (const source of sources) if ((text = readSession(source)) !== null) break;
  if (text === null) return "absent";
  const to = physical(options.to);
  const moved = retargetQwenSession(text, sessionId, to);
  const directory = chatsDirFor(options.runtimeDir, to);
  const target = join(directory, name);
  const existing = readSession(target);
  if (existing === moved) return "present";
  const temporary = join(directory, `.codemux-move-${randomUUID()}.tmp`);
  try {
    const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    // Every byte, or an error: a short write is never linked into place.
    try { writeAllSync(descriptor, moved, options.write); } finally { closeSync(descriptor); }
    // Set aside only once the new copy is whole: a failed write leaves the
    // older file under its name.
    if (existing !== null) setAsideQwenSession(target);
    linkSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return "copied";
}

/** A runtime-directory value as Qwen resolves it: a relative one is read
 * against the process directory (chunk-ZYDMQCQP.js:480-515). */
const under = (cwd: string, value: string): string => isAbsolute(value) ? value : resolve(cwd, value);

/** The runtime directories a session's turns can have run with, as
 * functions of the working directory: a caller-owned home's, else the
 * strict session home and the operator's own (QWEN_RUNTIME_DIR, else the
 * Qwen home). */
export function qwenRuntimeDirs(options: { sessionId: string; harnessHome: string; callerHome?: string; environment?: NodeJS.ProcessEnv }): Array<(cwd: string) => string> {
  if (options.callerHome !== undefined) {
    const runtime = join(options.callerHome, ".qwen", "runtime");
    return [() => runtime];
  }
  const strict = qwenSessionStrictHomePath(options.harnessHome, options.sessionId);
  const ambient = (options.environment ?? process.env).QWEN_RUNTIME_DIR;
  return [() => strict, (cwd) => ambient ? under(cwd, ambient) : under(cwd, options.harnessHome)];
}

export const QWEN_COPY_MOVE: TurnCopyMove = {
  copy(_run, target) {
    if (target.from === null) throw new Error("the directory the session is in was not recorded");
    const outcomes = qwenRuntimeDirs({ sessionId: target.sessionId, harnessHome: target.harnessHome, callerHome: target.callerHome })
      .map((runtimeDir) => copyQwenSession({
        sourceRuntimeDir: runtimeDir(target.from!), runtimeDir: runtimeDir(target.cwd),
        sessionId: target.sessionId, from: target.from!, to: target.cwd,
      }));
    if (outcomes.every((outcome) => outcome === "absent")) {
      throw new Error(`no Qwen session file for ${target.sessionId} in the project of ${target.from}`);
    }
    return Promise.resolve(target.sessionId);
  },
};
