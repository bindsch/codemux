/** `session --resume <id> --rebind-cwd` on Cursor. cursor-agent 2026.12.10
 * opens a resumed chat only from `<config dir>/chats/<md5 of the current
 * directory>/<id>` (src/state/index.ts in its bundle: `createHash("md5")
 * .update(resolve(cwd))`), and a resume from another directory starts an
 * empty conversation under the same id without an error. It has no export
 * or import, so the move is a copy codemux writes
 * (src/session/turn-driver-move.ts): a new chat directory under the same
 * id in the new directory's hash, holding the store files as they are and
 * a `meta.json` whose `cwd` names the new directory. The store itself
 * carries no path: its `meta` row names the agent id, the root blob, the
 * mode and the blob key. The old chat directory is read and never
 * written. A directory the session was in before still holds the copy it
 * left there: that older directory is renamed beside itself
 * (`<id>.codemux-stale-<milliseconds>`) and the new copy takes its place,
 * so a move back never resumes the older history. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cursorPrivateStateRoot, cursorSessionHomePath } from "../cursor-hermetic.js";
import { readUtf8FileBounded } from "../file-io.js";
import { ensureDirectoriesNoFollow } from "../nofollow-tree.js";
import { writeAllSync } from "../write-all.js";
import { CURSOR_SESSION_ID_PATTERN } from "./cursor-session.js";
import type { TurnCopyMove } from "./turn-driver-move.js";

const MAX_STORE_BYTES = 1024 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
/** The store and the two files SQLite keeps beside it between writers. */
const STORE_FILES = ["store.db", "store.db-wal", "store.db-shm"] as const;
export const CURSOR_STALE_SUFFIX = ".codemux-stale-";

/** The directory of one working directory's chats under a config directory. */
export function cursorChatsDir(configDir: string, cwd: string): string {
  return join(configDir, "chats", createHash("md5").update(resolve(cwd)).digest("hex"));
}

/** The path as the harness process names it: the kernel's spelling when
 * the directory exists, else the given one (a moved-away directory). */
function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** One file's bytes, read without following a link; null when absent. */
function readStoreFile(path: string): Buffer | null {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    if (stat.size > MAX_STORE_BYTES) throw new Error(`${path} is larger than ${MAX_STORE_BYTES} bytes`);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return bytes.subarray(0, offset);
  } finally {
    closeSync(descriptor);
  }
}

function writeStoreFile(path: string, bytes: Buffer): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeAllSync(descriptor, bytes); } finally { closeSync(descriptor); }
}

/** The chat's `meta.json` with the directory replaced. A missing or
 * unreadable record yields one that names the directory alone. */
export function retargetCursorMeta(text: string | null, cwd: string): string {
  let record: Record<string, unknown> = {};
  try {
    const value: unknown = text === null ? null : JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) record = value as Record<string, unknown>;
  } catch { /* a cut record: the directory alone */ }
  return JSON.stringify({ ...record, cwd });
}

function isDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
}

function setAside(path: string): void {
  const stamp = `${path}${CURSOR_STALE_SUFFIX}${Date.now()}`;
  let aside = stamp;
  for (let n = 1; lstatSync(aside, { throwIfNoEntry: false }) !== undefined; n += 1) aside = `${stamp}-${n}`;
  renameSync(path, aside);
}

export type CursorCopyOutcome = "copied" | "present" | "absent";

/** Copies chat `sessionId` from the hash of `from` to the hash of `to`
 * inside one config directory. "absent": the config directory holds no
 * store of the chat for `from`. "present": the new hash already holds the
 * same bytes in every store file (a move that was interrupted after the copy). The copy
 * is built in a temporary directory and renamed into place, so Cursor
 * never opens a partial chat. */
export function copyCursorChat(options: { configDir: string; sessionId: string; from: string; to: string }): CursorCopyOutcome {
  const { sessionId, configDir } = options;
  if (!CURSOR_SESSION_ID_PATTERN.test(sessionId)) throw new Error("not a Cursor chat id");
  const sources = [...new Set([physical(options.from), resolve(options.from)])]
    .map((directory) => join(cursorChatsDir(configDir, directory), sessionId));
  const source = sources.find((directory) => isDirectory(directory) && readStoreFile(join(directory, "store.db")) !== null);
  if (source === undefined) return "absent";
  const to = physical(options.to);
  const files = STORE_FILES.map((name) => [name, readStoreFile(join(source, name))] as const);
  let metaText: string | null = null;
  try {
    metaText = readUtf8FileBounded(join(source, "meta.json"), { maxBytes: MAX_META_BYTES, label: "Cursor chat record", noFollow: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Each component is created without following a link: the sandboxed
  // harness can write this tree (src/nofollow-tree.ts).
  const hashDir = ensureDirectoriesNoFollow(configDir, ["chats", createHash("md5").update(to).digest("hex")]);
  const target = join(hashDir, sessionId);
  if (isDirectory(target)) {
    // Every store file must match, not store.db alone (review 25): SQLite
    // keeps new turns in store.db-wal until a checkpoint, so a target with
    // the same database file can still lack the source's newest history.
    // A file one side lacks is a difference too.
    const same = files.every(([name, bytes]) => {
      const held = readStoreFile(join(target, name));
      return bytes === null ? held === null : held !== null && held.equals(bytes);
    });
    if (same) return "present";
  }
  const temporary = join(hashDir, `.codemux-move-${randomUUID()}`);
  try {
    ensureDirectoriesNoFollow(hashDir, [temporary.slice(hashDir.length + 1)]);
    for (const [name, bytes] of files) if (bytes !== null) writeStoreFile(join(temporary, name), bytes);
    writeFileSync(join(temporary, "meta.json"), retargetCursorMeta(metaText, to), { flag: "wx", mode: 0o600 });
    // Set aside only once the new copy is whole.
    if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) setAside(target);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return "copied";
}

/** The config directories a chat's turns can have run with: a caller-owned
 * home's, else the one Cursor resolves from the operator's environment
 * (cursor-config/dist/paths.js: CURSOR_CONFIG_DIR, XDG_CONFIG_HOME, home). */
export function cursorConfigDirs(options: { harnessHome: string; sessionId?: string; callerHome?: string; environment?: NodeJS.ProcessEnv }): string[] {
  if (options.callerHome !== undefined) return [join(options.callerHome, ".cursor")];
  const environment = options.environment ?? process.env;
  const named = environment.CURSOR_CONFIG_DIR?.trim() ? environment.CURSOR_CONFIG_DIR
    : environment.XDG_CONFIG_HOME?.trim() ? join(environment.XDG_CONFIG_HOME, "cursor") : undefined;
  // A hermetic session's chats live in its private home.
  const hermetic = options.sessionId === undefined ? [] : [cursorPrivateStateRoot(cursorSessionHomePath(options.harnessHome, options.sessionId))];
  // The recorded home may itself be a private HOME.
  return [...new Set([...hermetic, cursorPrivateStateRoot(options.harnessHome), ...(named === undefined ? [] : [resolve(named)]), options.harnessHome])];
}

export const CURSOR_COPY_MOVE: TurnCopyMove = {
  copy(_run, target) {
    if (target.from === null) throw new Error("the directory the session is in was not recorded");
    const outcomes = cursorConfigDirs({ harnessHome: target.harnessHome, sessionId: target.sessionId, callerHome: target.callerHome })
      .map((configDir) => copyCursorChat({ configDir, sessionId: target.sessionId, from: target.from!, to: target.cwd }));
    if (outcomes.every((outcome) => outcome === "absent")) {
      throw new Error(`no Cursor chat store for ${target.sessionId} in the directory ${target.from}`);
    }
    return Promise.resolve(target.sessionId);
  },
};
