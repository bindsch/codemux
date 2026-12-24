/**
 * The chat history files behind aider's answer extraction, on two
 * surfaces. Every run creates a temporary private history file and
 * extracts its assistant answer before cleanup. A banner or provider
 * diagnostic on stdout cannot establish success. On the session path the aider
 * session driver reads the history every turn
 * (src/session/aider-driver.ts), anchoring each turn's reply past the
 * header block the text rules build (src/aider-history-text.ts, split
 * out with them), and every session owns a persistent per-session
 * history file (`~/.aider/.codemux/sessions/<id>/`,
 * src/session/aider-session.ts) — created non-hermetic, deliberately
 * kept as the resume state, never removed at exit.
 *
 * Aider's stdout in `--message` mode is a transcript, not a reply: the
 * announcement banner ("Aider v0.86.2", model line), git notices ("Git
 * repository created in …", `main.py` at 0.86.2) and per-exchange summaries
 * print around the model's answer, so the hermetic check's exact-OK test
 * cannot run on raw stdout. The chat history file carries the exchange in
 * Markdown instead: the user turn is written as an `#### ` section
 * (`io.user_input`), tool chatter as `> ` blockquotes (`io.tool_output`),
 * and the model's answer verbatim after it (`io.ai_output`,
 * `io.append_chat_history` at 0.86.2) — so the answer is the bare text
 * after the first `#### ` header (this run's user turn), before the
 * blockquote that ends it.
 *
 * Codemux pins the RUN path's history to per-run files under
 * `~/.aider/.codemux/` instead of /dev/null. `~/.aider` is not an
 * operator instruction channel — aider reads user slash commands from
 * `~/.aider/commands/` only when a message starts with `/`, and no
 * codemux prompt can: both paths refuse a prompt whose first
 * non-whitespace character is `/` or `!` before aider sees it (the run
 * path in AiderAdapter.validateRunRequest, the session driver before
 * the ack — review D10, security), and nothing else scans the
 * directory wholesale — and unlike the temp root it stays visible to a
 * sandboxed harness. Run files are 0600 under a 0700 parent and are
 * removed at
 * exit; files of codemux processes that died are swept after two days,
 * longer than any run may last. Session files live one level down
 * (`sessions/<uuid>/history.md`) on a different lifecycle: kept as the
 * resume state, swept only after 28 idle days (aider-session.ts).
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { ensureDirectoriesNoFollow } from "./nofollow-tree.js";
import { pidProbeAlive } from "./process-table.js";
import {
  recordTrustedParent,
  removeUnderTrustedParent,
  removeUnderTrustedParentOrThrow,
  reportingHook,
  type TrustedParentRecord,
} from "./safe-remove.js";

export interface AiderHistoryFile {
  /** The path to pass as `--chat-history-file`. */
  path: string;
  /** Removes the file. */
  finalize: () => void;
}

const PARENT_DIR_NAME = ".codemux";
const FILE_PREFIX = "history-";

// A codemux that died without its exit handler leaves the file behind; it is
// swept only once older than any run could still be reading it.
const STALE_FILE_MS = 2 * 86_400_000;

/** Removes files left behind by codemux processes that no longer exist. */
function sweepStaleFiles(parent: string): void {
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = /^history-(\d+)-/.exec(entry);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || pidProbeAlive(pid)) continue;
    const path = join(parent, entry);
    let age: number;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (age < STALE_FILE_MS) continue;
    // One bad entry must not block the run, or every later run: the entry
    // stays, the sweep moves on, and the operator learns why (an entry the
    // sweep cannot remove is never cleaned up by retrying it either).
    try {
      rmSync(path, { force: true });
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : "";
      console.error(`aider: could not remove the stale history file ${path}${detail}`);
    }
  }
}

/**
 * Creates a fresh chat history file. `home` is the real user home the run
 * sees (aider has no state directory of its own).
 */
export function createAiderHistoryFile(home: string): AiderHistoryFile {
  const parent = join(home, ".aider", PARENT_DIR_NAME);
  // A run with write access to the home could have replaced `.aider` or the
  // parent with a symlink, pointing the new file and the sweep's rm
  // elsewhere. Each component is created without following a link
  // (src/nofollow-tree.ts): a recursive mkdir created the parent behind a
  // linked `.aider`, and the lstat below then saw a real directory there
  // (review 18). The home itself is the caller's own path.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try { ensureDirectoriesNoFollow(realpathSync(home), [".aider", PARENT_DIR_NAME]); }
  catch (error) { throw new Error(`${parent} must be a directory owned by the current user, with no link on the way to it (${error instanceof Error ? error.message : String(error)})`); }
  const parentStat = lstatSync(parent);
  if (
    !parentStat.isDirectory() ||
    (process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      parentStat.uid !== process.getuid())
  ) {
    throw new Error(`${parent} must be a directory owned by the current user`);
  }
  sweepStaleFiles(parent);
  // Recorded for the finalizer's revalidation (src/safe-remove.ts): an
  // aider child with write access to the home could have replaced `.codemux`
  // between creation and cleanup, and a bare rm then removed the same-named
  // history file wherever the replacement points. The parent is revalidated
  // by device and inode, not only by the lstat above.
  const parentRecord: TrustedParentRecord = recordTrustedParent(parent);
  const path = join(parent, `${FILE_PREFIX}${process.pid}-${randomBytes(6).toString("hex")}.md`);
  // Guarded from the file's creation to its finalizer's registration
  // (review round 123): a write that fails here removes the just-made file
  // through the same revalidated removal the finalizer uses, and the
  // original error reaches the caller instead of an empty or partial file
  // the days-later stale sweep has to reclaim. The parent itself stays —
  // it is the shared, persistent `.codemux` directory every run uses.
  // The create is exclusive, and EEXIST removes nothing: an entry already
  // at the name is not this run's (review round 124).
  try {
    writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      removeUnderTrustedParent(path, parentRecord, `the aider history file ${path}`);
    }
    throw error;
  }

  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    // Thrown when refused or failed, so the adapter's cleanup reports the
    // kept file; it stays retryable, and the exit hook retries and reports
    // (the shared rule; review round 104 caught the kimi twin of this
    // pattern setting `finalized` before the removal).
    removeUnderTrustedParentOrThrow(path, parentRecord, `the aider history file ${path}`);
    finalized = true;
    process.off("exit", atExit);
  };
  const atExit = reportingHook(finalize);
  process.once("exit", atExit);

  return { path, finalize };
}

// The largest chat history read codemux makes: the biggest legal prompt
// (MAX_PROMPT_BYTES, 16 MiB in validation.ts) echoed as the user turn,
// plus the reply, reasoning and tool chatter around it. On the run path
// this bounds the whole per-run file; on the session path it bounds
// ONE turn's delta — the accumulated session history has no size limit
// from codemux's side, because the driver reads only the slice past its
// consumed byte offset (review D8, correctness 2), while a harness that
// can write the directory could grow a single exchange without bound,
// so the read fails closed beyond it.
export const MAX_HISTORY_BYTES = 32 * 1024 * 1024;

/**
 * Opens a history file under the trust rules every read here shares.
 * The sandboxed harness can write the directory the file lives in
 * (~/.aider/.codemux is harness state), so a plain open would follow a
 * harness-planted symlink to a file outside the sandbox and read it
 * without bound — inside codemux, which runs outside the sandbox. The
 * open passes O_NOFOLLOW (a final symlink is refused) and O_NONBLOCK
 * (the pattern `readUtf8FileBounded` already uses): a harness that
 * replaced the file with a FIFO would otherwise park
 * `openSync(O_RDONLY)` until a writer appears, and these reads run
 * after the subprocess timeout is cleared, so nothing else would stop
 * it. The descriptor must be a regular file. Regular files ignore
 * O_NONBLOCK, and platforms without O_NOFOLLOW (win32) get whatever
 * the open allows there. Any refusal answers null.
 */
function openTrustedHistory(path: string): { fd: number; stat: Stats } | null {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const nonBlock = constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | nonBlock | noFollow);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return null;
    }
    return { fd, stat };
  } catch {
    closeSync(fd);
    return null;
  }
}

/**
 * Reads the RUN history whole, for extraction, at most
 * MAX_HISTORY_BYTES of it under the shared trust rules
 * (openTrustedHistory); any refusal returns null and the caller fails
 * closed on stdout alone. The bound is on the read itself, not only the
 * size check before it: a writer can append between the two, so the
 * read takes at most one byte past the bound and a history that grew
 * past it answers null (review round 199). The session path must not
 * use this read: a session's history accumulates every exchange and
 * outgrows any whole-file bound, so the session driver reads each
 * turn's bounded delta instead (readAiderHistoryDelta, review D8).
 */
export function readAiderHistory(path: string): string | null {
  const opened = openTrustedHistory(path);
  if (opened === null) return null;
  try {
    if (opened.stat.size > MAX_HISTORY_BYTES) return null;
    // Chunks, not one buffer of the whole bound: a history is a few
    // kilobytes and the bound is 32 MiB.
    const chunks: Buffer[] = [];
    let read = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_HISTORY_BYTES + 1 - read));
      const got = readSync(opened.fd, chunk, 0, chunk.length, read);
      if (got <= 0) break;
      chunks.push(chunk.subarray(0, got));
      read += got;
      if (read > MAX_HISTORY_BYTES) return null;
    }
    return Buffer.concat(chunks, read).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(opened.fd);
  }
}

/** One completed session turn's read of its history file: the bytes
 * past the offset earlier turns consumed (the delta this turn's
 * exchange appended, the driver's verdict input), and the offset the
 * next turn must consume from. */
export interface AiderHistoryDelta {
  text: string;
  sizeBytes: number;
}

/**
 * Decodes a history delta fatal-strict, the way the session process
 * layer decodes harness lines. Malformed bytes answer null, so the
 * caller treats the history as unreliable and never commits the offset
 * a corrupted delta asked for (review round 87; `Buffer.toString`
 * replaced the bad bytes with U+FFFD and let them pass as a reply). A
 * delta that ends inside a multibyte character is malformed too: the
 * history is read after the turn's process tree has settled, so no
 * writer remains to complete the character (review round 88).
 */
function decodeHistoryDelta(buffer: Buffer): string | null {
  try {
    // ignoreBOM keeps a leading U+FEFF in the text instead of dropping it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return null;
  }
}

/**
 * Reads the SESSION history's bytes past `offsetBytes` under the shared
 * trust rules (openTrustedHistory). A session's history accumulates
 * every exchange and can outgrow MAX_HISTORY_BYTES many times over, so
 * the run read's whole-file bound cannot apply here: applied to the
 * file, it ended every long session's finished turns as "unreadable"
 * and refused every later resume, though nothing was corrupt (review
 * D8, correctness 2 — the bound was sized for one `--message` run).
 * The bound moves to the read itself: a file that shrank below the
 * offset (the session's own state truncated), or a delta larger than
 * one run's whole history (a single exchange cannot legitimately be
 * one), answers null and the caller fails closed. So does a delta that
 * is not valid UTF-8, an incomplete trailing character included
 * (decodeHistoryDelta): the byte offset is not committed.
 */
export function readAiderHistoryDelta(
  path: string,
  offsetBytes: number
): AiderHistoryDelta | null {
  const opened = openTrustedHistory(path);
  if (opened === null) return null;
  try {
    const size = opened.stat.size;
    if (size < offsetBytes) return null;
    const length = size - offsetBytes;
    if (length > MAX_HISTORY_BYTES) return null;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const got = readSync(opened.fd, buffer, read, length - read, offsetBytes + read);
      if (got <= 0) return null; // the file shrank under the read
      read += got;
    }
    const text = decodeHistoryDelta(buffer.subarray(0, read));
    if (text === null) return null;
    // The last byte actually read, so bytes that landed between the
    // fstat and the read are the NEXT turn's delta, never skipped.
    return { text, sizeBytes: offsetBytes + read };
  } catch {
    return null;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * The session history's size in bytes under the shared trust rules
 * (openTrustedHistory), reading none of its content: the driver's
 * resume baseline. A resumed session's history can be any size — the
 * content bound belongs to each turn's delta read, not to the file —
 * and what must not grow without bound is what codemux reads, which
 * here is nothing.
 */
export function aiderHistorySizeBytes(path: string): number | null {
  const opened = openTrustedHistory(path);
  if (opened === null) return null;
  closeSync(opened.fd);
  return opened.stat.size;
}
