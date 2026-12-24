/** Guards for loading a Gemini CLI session over ACP. Gemini CLI 0.60.0
 * loses a loaded session's history in two ways, both read in its bundle
 * and seen live on 2026-12-11 (Linux, through codemux):
 *
 * 1. `session/load` starts a new recording for the loaded id before it
 *    resolves the old one (GeminiAgent.loadSession calls
 *    initializeSessionConfig first, gemini-LUNNHKPJ.js:16097-16112). The
 *    recording appends a metadata record and a one-message `$set` to
 *    `session-<UTC minute>-<first 8 of the id>.jsonl`
 *    (ChatRecordingService.initialize, chunk-M6NSK26M.js:286078-286104).
 *    In the clock minute the session was created in, that file is the
 *    transcript itself, and the `$set` replaces its messages: the load
 *    then fails with "No previous sessions found for this project."
 * 2. In any later minute the same records land in a new file beside the
 *    transcript. At the start of every Gemini process, session cleanup
 *    (on by default) takes a file with no resumable message for a broken
 *    session and deletes every file that ends in the same eight characters
 *    (cleanupExpiredSessions, chunk-OCLZG6C5.js:10283-10370): the
 *    transcript goes with it. The match is on the eight characters, not
 *    the session id: a broken or expired file of another session whose id
 *    starts the same way takes this session's transcript too, and only
 *    the files of the starting process's own id are spared.
 *
 * Codemux reads the store and writes nothing in it. Against 1 it waits for
 * the next clock minute before a load. Against 2 it turns session cleanup
 * off in the settings it writes for a turn (src/session/gemini-settings.ts),
 * and where the turn runs on the operator's own settings with cleanup on,
 * it refuses to start Gemini while such a file exists, or while any other
 * file shares the eight characters (codemux does not predict when Gemini
 * expires another session). A session whose files are already gone gets
 * an error that says so. */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 10000;
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** A part of the store that exists and that codemux could not read. */
class Unreadable extends Error {}
const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The chats directory of `cwd`'s project by Gemini's own project list;
 * null when there is no list or it does not name the project. Throws
 * Unreadable when the list exists and cannot be read. */
function chatsDir(brandHome: string, cwd: string): string | null {
  const path = join(brandHome, "projects.json");
  let registry: unknown;
  try {
    registry = JSON.parse(readUtf8FileBounded(path, { maxBytes: 1024 * 1024, label: "Gemini projects", noFollow: false }));
  } catch (error) {
    if (!existsSync(path)) return null;
    throw new Unreadable(`${path} cannot be read (${detail(error)})`);
  }
  const projects = object(registry) && object(registry.projects) ? registry.projects : {};
  const slug = projects[process.platform === "win32" ? resolve(cwd).toLowerCase() : resolve(cwd)];
  return typeof slug === "string" && /^[a-zA-Z0-9_-]+$/.test(slug) ? join(brandHome, "tmp", slug, "chats") : null;
}

/** The chats directory of `cwd`'s project under a `.gemini` directory, by
 * Gemini's own project list; null when the list does not name the project
 * or cannot be read. */
export function geminiChatsDir(brandHome: string, cwd: string): string | null {
  try { return chatsDir(brandHome, cwd); } catch { return null; }
}

/** The messages of a session file as Gemini reads them (a `$set` of
 * `messages` replaces what came before). Null when the file is not this
 * session's. Throws Unreadable when the file cannot be read. */
function sessionMessages(path: string, sessionId: string, maxBytes = MAX_BYTES): Json[] | null {
  let text: string;
  try {
    text = readUtf8FileBounded(path, { maxBytes, label: "Gemini session", noFollow: true });
  } catch (error) {
    throw new Unreadable(`${path} cannot be read (${detail(error)})`);
  }
  try {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    const first: unknown = JSON.parse(lines[0] ?? "null");
    if (!object(first) || first.sessionId !== sessionId) return null;
    let messages = new Map<string, Json>();
    const take = (message: unknown): void => {
      if (object(message) && typeof message.id === "string" && typeof message.type === "string") messages.set(message.id, message);
    };
    for (const line of lines.slice(1)) {
      let record: unknown;
      try { record = JSON.parse(line); } catch { continue; }
      if (!object(record)) continue;
      if (object(record.$set)) {
        if (Array.isArray(record.$set.messages)) { messages = new Map(); record.$set.messages.forEach(take); }
      } else take(record);
    }
    return [...messages.values()];
  } catch { return null; }
}

/** A message's text, as far as blank or not matters. */
const messageText = (message: Json): string => typeof message.content === "string" ? message.content
  : Array.isArray(message.content) ? message.content.map((part) => object(part) && typeof part.text === "string" ? part.text : "").join("") : "";

/** Whether a session file holds a message Gemini would resume; its setup
 * message does not count. Null when the file is not this session's. */
function resumable(path: string, sessionId: string, maxBytes = MAX_BYTES): boolean | null {
  const messages = sessionMessages(path, sessionId, maxBytes);
  if (messages === null) return null;
  return messages.some((message) => message.type === "gemini" || (message.type === "user" && !messageText(message).includes("<session_context>")));
}

/** What a file that carries `sessionId` is among the session's files:
 * the transcript Gemini resumes (it holds a resumable message), or a file
 * with the id and no such message, which Gemini skips when it resolves a
 * session (getAllSessionFiles drops a file without resumable content,
 * chunk-OCLZG6C5.js:9958-9981). "unknown" when the file is not this
 * session's or cannot be read within `maxBytes`. */
export function geminiSessionFileKind(path: string, sessionId: string, maxBytes: number): "transcript" | "empty" | "unknown" {
  try {
    const kind = resumable(path, sessionId, maxBytes);
    return kind === null ? "unknown" : kind ? "transcript" : "empty";
  } catch { return "unknown"; }
}

/** How many `session/update` notifications Gemini sends to replay a
 * session's history after `session/load` (Session.streamHistory,
 * gemini-LUNNHKPJ.js:14898-14956): one for each user message with text,
 * and for a model message one for each thought, one for its text, and one
 * for each tool call. Null when the session has no single transcript. */
export function geminiReplayUpdateCount(files: GeminiSessionFiles | null, sessionId: string): number | null {
  if (files === null || files.transcripts.length !== 1) return null;
  let messages: Json[] | null;
  try { messages = sessionMessages(join(files.chats, files.transcripts[0]!), sessionId); } catch { return null; }
  if (messages === null) return null;
  let count = 0;
  for (const message of messages) {
    const text = messageText(message).trim() !== "" ? 1 : 0;
    if (message.type === "user") count += text;
    else if (message.type === "gemini") {
      count += text + (Array.isArray(message.thoughts) ? message.thoughts.length : 0) + (Array.isArray(message.toolCalls) ? message.toolCalls.length : 0);
    }
  }
  return count;
}

export interface GeminiSessionFiles {
  chats: string;
  /** File names that hold the session's messages. */
  transcripts: string[];
  /** File names that carry the session's id and no resumable message. */
  empty: string[];
  /** Every other file name that ends in the id's first eight characters:
   * another session's file, or one whose first record names no session.
   * Gemini's cleanup deletes by those eight characters. */
  others: string[];
}

/** The files of one session in `cwd`'s project; null when Gemini has no
 * chats directory for the project. Throws Unreadable when a part of the
 * store exists and cannot be read, or holds more files than are scanned:
 * what a Gemini start would delete is then unknown. */
function scanSessionFiles(brandHome: string, cwd: string, sessionId: string): GeminiSessionFiles | null {
  const chats = chatsDir(brandHome, cwd);
  if (chats === null) return null;
  let names: string[];
  try {
    names = readdirSync(chats);
  } catch (error) {
    if (!existsSync(chats)) return null;
    throw new Unreadable(`${chats} cannot be listed (${detail(error)})`);
  }
  // Gemini's cleanup matches `.json` and `.jsonl` (sessionCleanup.ts, the
  // bundle's matchingFiles filter); a `.json` file is never this session's.
  const short = sessionId.slice(0, 8);
  names = names.filter((name) => name.startsWith("session-") && (name.endsWith(`-${short}.jsonl`) || name.endsWith(`-${short}.json`)));
  if (names.length > MAX_ENTRIES) throw new Unreadable(`${chats} holds more than ${MAX_ENTRIES} files for the session's id prefix`);
  const files: GeminiSessionFiles = { chats, transcripts: [], empty: [], others: [] };
  for (const name of names.sort()) {
    const kind = name.endsWith(".jsonl") ? resumable(join(chats, name), sessionId) : null;
    (kind === null ? files.others : kind ? files.transcripts : files.empty).push(name);
  }
  return files;
}

/** The files of one session in `cwd`'s project; null when the project or
 * its chats directory is absent or cannot be read. */
export function geminiSessionFiles(brandHome: string, cwd: string, sessionId: string): GeminiSessionFiles | null {
  try { return scanSessionFiles(brandHome, cwd, sessionId); } catch { return null; }
}

/** The file a `session/load` at `now` appends its new recording to. */
export function geminiLoadFileName(sessionId: string, now: Date): string {
  return `session-${now.toISOString().slice(0, 16).replace(/:/g, "-")}-${sessionId.slice(0, 8)}.jsonl`;
}

/** Milliseconds to wait before a load at `now`, so that its recording does
 * not land in the transcript: the rest of the clock minute and one second.
 * Zero when the file of this minute is not a transcript. */
export function geminiLoadDelayMs(files: GeminiSessionFiles | null, sessionId: string, now: Date): number {
  if (files === null || !files.transcripts.includes(geminiLoadFileName(sessionId, now))) return 0;
  return 61_000 - (now.getUTCSeconds() * 1000 + now.getUTCMilliseconds());
}

/** Whether the settings file in a `.gemini` directory turns session
 * cleanup off. Unreadable or absent settings leave Gemini's default: on. */
export function geminiCleanupDisabled(brandHome: string): boolean {
  try {
    const settings: unknown = Bun.JSONC.parse(readUtf8FileBounded(join(brandHome, "settings.json"), { maxBytes: 1024 * 1024, label: "gemini settings", noFollow: false }));
    const retention = object(settings) && object(settings.general) ? settings.general.sessionRetention : undefined;
    return object(retention) && retention.enabled === false;
  } catch { return false; }
}

/** The reason not to start a Gemini process that would load `sessionId`,
 * or null. `brandHome` is the `.gemini` directory the process runs with. */
export function geminiLoadRefusal(brandHome: string, cwd: string, sessionId: string): string | null {
  let files: GeminiSessionFiles | null;
  try {
    files = scanSessionFiles(brandHome, cwd, sessionId);
  } catch (error) {
    // A store that exists and cannot be scanned may hold a file that makes
    // Gemini's cleanup delete the session. With cleanup off nothing is deleted.
    if (!(error instanceof Unreadable)) throw error;
    if (geminiCleanupDisabled(brandHome)) return null;
    return `cannot check that starting Gemini CLI keeps the history of session ${sessionId}: ${error.message}. ` +
      "Gemini CLI 0.60.0's session cleanup deletes a session beside which an earlier load left a file, and codemux could not rule that out. " +
      `Nothing was started and the store is unchanged. Make the store readable, or set general.sessionRetention.enabled to false in ${join(brandHome, "settings.json")}, then resume`;
  }
  if (files === null) return null;
  if (files.transcripts.length === 0) {
    return `Gemini CLI no longer has the history of session ${sessionId}: no file in ${files.chats} holds its messages. ` +
      "Gemini CLI 0.60.0 deletes a session's files when another Gemini process starts in the same project after the session was loaded once " +
      "(its session cleanup, on by default). The history cannot be recovered; start a new session";
  }
  if ((files.empty.length === 0 && files.others.length === 0) || geminiCleanupDisabled(brandHome)) return null;
  if (files.empty.length === 0) {
    return `starting Gemini CLI now could delete the history of session ${sessionId}: ${files.others.join(", ")} in ${files.chats} ` +
      "ends in the same eight characters as the session's transcript and belongs to another session or names none, " +
      "and Gemini CLI 0.60.0's session cleanup deletes every file that ends in those characters once it removes one of them. " +
      "Nothing was started and the history is intact. " +
      `Set general.sessionRetention.enabled to false in ${join(brandHome, "settings.json")}, then resume`;
  }
  return `starting Gemini CLI now would delete the history of session ${sessionId}: an earlier load left ${files.empty.join(", ")} beside the transcript in ${files.chats}, ` +
    "and Gemini CLI 0.60.0's session cleanup deletes both at its next start. Nothing was started and the history is intact. " +
    `Set general.sessionRetention.enabled to false in ${join(brandHome, "settings.json")}, then resume`;
}
