// The native-session file: the harness's own id for a session, where it
// differs from the codemux id (src/session/turn-driver-move.ts). It sits beside the session registry
// and not inside it, because a codemux release reads a registry record
// with a key it does not know as a corrupt registry, backs the file up,
// and starts an empty one. The registry record shape therefore stays the
// one 2.2.0 wrote, and everything a move adds lives here. An older codemux
// never opens this file.
//
// One entry per moved session, keyed by the codemux session id:
// `cwd` is the directory the harness's own session is in, and `native_id`
// is the harness's id for it once a copy changed that id. A move is
// pending while `cwd` differs from the registry record's `cwd`: the claim
// writes the old directory here before the registry gets the new one, and
// the driver writes the new directory with the copy's id. A crash between
// any two of these writes leaves a state the next resume reads correctly.
//
// A file that cannot be read as a whole is never dropped without a trace.
// The next write renames it to `session-native-ids.json.corrupt-<ms>` and
// records, in the new file's `unrecovered` key, that file's name and the
// id of every session the registry held then: any of them may have had an
// entry in it. A resume of a listed session fails until its entry is
// restored or its id is removed from the list (docs/sessions.md).
//
// The reader ignores keys it does not know and the writer keeps them, so a
// later release can add a field without breaking this one. Every function
// here runs with the registry's writer lock held (inside `updateRegistry`).
import { constants, copyFileSync, linkSync, lstatSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { FileContentError, readUtf8FileBounded } from "../../file-io.js";
import { MAX_ID_CHARS } from "../protocol.js";
import { SAFE_SESSION_ID_PATTERN } from "../id-pattern.js";
import { NATIVE_ID_AGENTS } from "../rebind-state.js";
import { resolveRegistryPath, writeRegistryAtomic } from "../registry-io.js";
import { TRANSIENT_READ_CODES } from "./format.js";

export interface NativeSession {
  /** The harness's own id, when a copy changed it. */
  native_id?: string;
  /** The directory the harness's session is in. */
  cwd: string;
}

/** The file's name. It shares no prefix with the registry's name, so an
 * older codemux's lock sweep and backup rotation never match it. */
export const NATIVE_IDS_FILE = "session-native-ids.json";
const MAX_BYTES = 4 * 1024 * 1024;

type Entries = Record<string, Record<string, unknown>>;
/** `corrupt`: the file exists and is not one this code can read as a whole
 * (not JSON, another shape, not UTF-8, too large). `entries` holds every
 * entry as written; one that fails `validEntry` is skipped by the reader
 * and kept by the writer. */
type Read = { ok: true; corrupt: boolean; top: Record<string, unknown>; entries: Entries; lost: Unrecovered } | { ok: false; error: string; transient?: true };
/** The renamed unreadable files and the sessions whose entries may be in them. */
interface Unrecovered { files: string[]; sessions: string[] }
const UNRECOVERED_KEY = "unrecovered";
const CORRUPT: Read = { ok: true, corrupt: true, top: {}, entries: {}, lost: { files: [], sessions: [] } };

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** The file's `unrecovered` record; null when the key holds another shape. */
function unrecovered(top: Record<string, unknown>): Unrecovered | null {
  if (!Object.hasOwn(top, UNRECOVERED_KEY)) return { files: [], sessions: [] };
  const value = top[UNRECOVERED_KEY];
  if (!isObject(value) || !isStrings(value["files"]) || !isStrings(value["sessions"])) return null;
  return { files: value["files"], sessions: value["sessions"] };
}

/** The hard link of the backup step, replaceable in tests: a filesystem
 * without links cannot be made on demand. */
export const nativeIdsFileOps: { link: (from: string, to: string) => void } = { link: linkSync };

export function nativeIdsPath(registryPath: string): string {
  return join(dirname(resolveRegistryPath(registryPath)), NATIVE_IDS_FILE);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a harness's own id can be recorded here. The writer and the
 * reader apply this one rule, so no accepted write makes a later read fail. */
export function isNativeSessionId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS && SAFE_SESSION_ID_PATTERN.test(id);
}

function validEntry(value: unknown): value is Record<string, unknown> & NativeSession {
  if (!isObject(value)) return false;
  if (typeof value["cwd"] !== "string" || value["cwd"].length === 0) return false;
  return value["native_id"] === undefined || isNativeSessionId(value["native_id"]);
}

function read(registryPath: string): Read {
  let text: string;
  try {
    text = readUtf8FileBounded(nativeIdsPath(registryPath), { maxBytes: MAX_BYTES, label: "native-session file", noFollow: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, corrupt: false, top: {}, entries: {}, lost: { files: [], sessions: [] } };
    if (error instanceof FileContentError) return CORRUPT;
    const reason = error instanceof Error ? error.message : String(error);
    // The registry's own read calls these codes the host's state (format.ts): a resume reports
    // them as unavailable, which a retry may pass, not as a trust refusal (review a35).
    const transient = TRANSIENT_READ_CODES.has((error as NodeJS.ErrnoException).code ?? "");
    return { ok: false, error: `cannot read the native-session file ${NATIVE_IDS_FILE}: ${reason}`, ...(transient ? { transient: true } : {}) };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const sessions = isObject(parsed) ? parsed["sessions"] : undefined;
  if (!isObject(parsed) || !isObject(sessions)) return CORRUPT;
  // An unreadable record of lost entries makes the whole file unreadable:
  // which sessions it named is not known.
  const lost = unrecovered(parsed);
  if (lost === null) return CORRUPT;
  return { ok: true, corrupt: false, top: parsed, entries: sessions as Entries, lost };
}

/** The entry of one session, or null when the session never moved. A file
 * that cannot be read or judged, or an entry of this session that is not
 * valid, is an error: without it a moved session would resume under its
 * old id, in the old directory's copy. Another session's invalid entry is
 * skipped. A session without an entry that the file lists as unrecovered
 * is an error too: its entry may be in a file that was renamed
 * (writeNativeSession). */
export function readNativeSession(registryPath: string, id: string): { ok: true; entry: NativeSession | null } | { ok: false; error: string; transient?: true } {
  const file = read(registryPath);
  if (!file.ok) return file;
  if (file.corrupt) return { ok: false, error: `the native-session file ${NATIVE_IDS_FILE} does not match the expected shape` };
  if (!Object.hasOwn(file.entries, id)) {
    if (!file.lost.sessions.includes(id)) return { ok: true, entry: null };
    return { ok: false, error: `the native-session file ${NATIVE_IDS_FILE} was unreadable and was renamed (${file.lost.files.join(", ")}); ` +
      `the entry of session ${id} may be in it. Restore that entry under "sessions", or remove ${id} from "${UNRECOVERED_KEY}.sessions" ` +
      `in ${NATIVE_IDS_FILE} to resume the session under its first id (docs/sessions.md, "A native-session file that cannot be read")` };
  }
  const entry: unknown = file.entries[id];
  if (!validEntry(entry)) return { ok: false, error: `the native-session file ${NATIVE_IDS_FILE} holds an invalid entry for session ${id}` };
  return { ok: true, entry };
}

/** Set (or with null, remove) one session's entry and drop the entries of
 * sessions the registry no longer holds. Returns an error message, or
 * null. Removing an entry from a file that does not hold it writes
 * nothing, so a host that never moves a session never gets the file.
 * No content of the file refuses the write: another session's invalid
 * entry is kept as written, this session's is replaced, and a file that
 * is unreadable as a whole is first renamed to
 * `session-native-ids.json.corrupt-<milliseconds>` beside it. The new
 * file then lists every other session the registry holds as unrecovered,
 * so their resumes keep failing (readNativeSession). The session written
 * here is not listed: this write is its entry, or its start as a new
 * session. */
export function writeNativeSession(registryPath: string, id: string, entry: NativeSession | null, liveIds: ReadonlySet<string>): string | null {
  if (entry !== null && (entry.cwd.length === 0 || (entry.native_id !== undefined && !isNativeSessionId(entry.native_id)))) {
    return `the native-session file ${NATIVE_IDS_FILE} cannot record this session: the harness's id or directory is not usable`;
  }
  const file = read(registryPath);
  if (!file.ok) return file.error;
  const path = nativeIdsPath(registryPath);
  const lost: Unrecovered = { files: [...file.lost.files], sessions: file.lost.sessions.filter((key) => key !== id && liveIds.has(key)) };
  // A name no earlier renamed file has: two in one millisecond must both be kept.
  const stamp = `${NATIVE_IDS_FILE}.corrupt-${Date.now()}`;
  let renamed = stamp;
  for (let n = 1; file.corrupt && lstatSync(join(dirname(path), renamed), { throwIfNoEntry: false }) !== undefined; n += 1) renamed = `${stamp}-${n}`;
  if (file.corrupt) {
    lost.files.push(renamed);
    lost.sessions.push(...[...liveIds].filter((key) => key !== id));
  }
  const changed = file.corrupt || lost.sessions.length !== file.lost.sessions.length;
  if (entry === null && !Object.hasOwn(file.entries, id) && !changed) return null;
  const entries: Entries = Object.create(null) as Entries; // an id may be `__proto__`
  for (const [key, value] of Object.entries(file.entries)) {
    if (key !== id && liveIds.has(key)) entries[key] = value;
  }
  if (entry !== null) {
    const previous: unknown = Object.hasOwn(file.entries, id) ? file.entries[id] : undefined;
    const kept: Record<string, unknown> = { ...(validEntry(previous) ? previous : {}), ...entry };
    if (entry.native_id === undefined) delete kept["native_id"];
    entries[id] = kept;
  }
  const top: Record<string, unknown> = { version: 1, ...file.top };
  // The record ends when no listed session is left in the registry.
  if (lost.sessions.length > 0) top[UNRECOVERED_KEY] = lost; else delete top[UNRECOVERED_KEY];
  let movedAside: string | null = null;
  if (file.corrupt) {
    // No other session and no entry: the file is renamed and none replaces
    // it. Otherwise the unreadable file keeps its name until the new file,
    // with its record, replaces it in one step: a crash in between leaves
    // a file that still refuses resumes, never a missing one.
    const empty = lost.sessions.length === 0 && entry === null;
    try {
      if (empty) renameSync(path, join(dirname(path), renamed));
      // A filesystem without links gets a copy, which also leaves the
      // unreadable file in place. Only what can be neither linked nor
      // copied (a directory) is renamed, and a failed write below puts
      // it back (review 25): the file's name is never left absent.
      else try { nativeIdsFileOps.link(path, join(dirname(path), renamed)); } catch {
        try {
          // Only a regular file of bounded size is copied: a link is not followed.
          const held = lstatSync(path);
          if (!held.isFile() || held.size > 16 * MAX_BYTES) throw new Error("not copyable");
          copyFileSync(path, join(dirname(path), renamed), constants.COPYFILE_EXCL);
        } catch {
          renameSync(path, join(dirname(path), renamed));
          movedAside = join(dirname(path), renamed);
        }
      }
    } catch (error) {
      return `cannot move the unreadable native-session file ${NATIVE_IDS_FILE} aside: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (empty) return null;
  }
  const payload = `${JSON.stringify({ ...top, sessions: entries }, null, 2)}\n`;
  // Every failure from here puts a renamed file back under its name.
  const restore = (): void => {
    if (movedAside !== null) { try { renameSync(movedAside, path); } catch { /* the renamed file stays under its new name */ } }
  };
  if (Buffer.byteLength(payload) > MAX_BYTES) {
    restore();
    return `the native-session file ${NATIVE_IDS_FILE} would exceed ${MAX_BYTES} bytes`;
  }
  try {
    writeRegistryAtomic(path, payload);
  } catch (error) {
    restore();
    return `cannot write the native-session file ${NATIVE_IDS_FILE}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

/** Remove the entry a new session's id may have inherited from an earlier
 * session of the same id. Only the harnesses of NATIVE_ID_AGENTS have entries. */
export function forgetNativeSession(registryPath: string, record: { id: string; agent: string }, sessions: ReadonlyArray<{ id: string }>): string | null {
  const outcome = forgetNativeSessionForStart(registryPath, record, sessions);
  return typeof outcome === "string" ? outcome : null;
}

/** forgetNativeSession for a session start, whose registry write follows.
 * Returns an error, or a function that puts the removed entry back: the
 * caller runs it when the registry write that follows fails, so the old
 * record never stays without its entry (review a35). `keepOthers` keeps
 * the entries and the unrecovered list of sessions the registry does not
 * hold: a registry that was reset from a corrupt file holds none, and its
 * backup can only be restored with their entries. */
export function forgetNativeSessionForStart(
  registryPath: string, record: { id: string; agent: string }, sessions: ReadonlyArray<{ id: string }>, keepOthers = false
): string | (() => void) | null {
  if (!NATIVE_ID_AGENTS.has(record.agent)) return null;
  const live = new Set(sessions.map((entry) => entry.id));
  const before = read(registryPath);
  if (before.ok && keepOthers) for (const key of [...Object.keys(before.entries), ...before.lost.sessions]) live.add(key);
  const held: unknown = before.ok && Object.hasOwn(before.entries, record.id) ? before.entries[record.id] : undefined;
  const error = writeNativeSession(registryPath, record.id, null, live);
  if (error !== null) return error;
  return () => { if (validEntry(held)) writeNativeSession(registryPath, record.id, held, live); };
}
