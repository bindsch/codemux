import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { piNativeSessionDir } from "../pi-launch.js";

/** The first line of a pi session file: its header, or null. */
function headerOf(path: string): { id?: unknown; cwd?: unknown } | null {
  let descriptor: number | null = null;
  try {
    // Pi can write this directory: a FIFO or a link planted under a
    // session's name must not block the resume or redirect the read.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(descriptor).isFile()) return null;
    const buffer = Buffer.alloc(64 * 1024);
    const read = readSync(descriptor, buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" ? value as { id?: unknown; cwd?: unknown } : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/** The files of session `id` among one directory's session files, by
 * name. pi names them `<timestamp>_<id>.jsonl` and keeps the id in the
 * header. */
function sessionFiles(directory: string, id: string): string[] {
  let names: string[];
  try { names = readdirSync(directory); } catch { return []; }
  return names.filter((entry) => entry.endsWith(`_${id}.jsonl`)).sort().map((name) => join(directory, name))
    .filter((path) => headerOf(path)?.id === id);
}

/** The first of them, or null. */
function sessionFile(directory: string, id: string): string | null {
  return sessionFiles(directory, id)[0] ?? null;
}

/** One key per entry of a session file, the header left out: the entry's
 * own id (pi's fork copies entries with their ids), else a hash of the
 * line. Null when the file cannot be read. */
function entryKeys(path: string): Set<string> | null {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(descriptor).isFile()) return null;
    const keys = new Set<string>();
    const take = (line: string): void => {
      if (line.trim() === "") return;
      let entry: unknown = null;
      try { entry = JSON.parse(line); } catch { /* keyed by its text */ }
      const record = entry !== null && typeof entry === "object" ? entry as { type?: unknown; id?: unknown } : null;
      if (record?.type === "session") return;
      keys.add(typeof record?.id === "string" ? `id:${record.id}` : `line:${createHash("sha256").update(line).digest("hex")}`);
    };
    const buffer = Buffer.alloc(1024 * 1024);
    const decoder = new TextDecoder();
    let rest = "";
    for (let read = readSync(descriptor, buffer, 0, buffer.length, null); read > 0; read = readSync(descriptor, buffer, 0, buffer.length, null)) {
      const lines = (rest + decoder.decode(buffer.subarray(0, read), { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(take);
    }
    take(rest + decoder.decode());
    return keys;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/** What the turn of a moved pi session does first. `source`: the session
 * file to fork into the new directory, or null when nothing is forked.
 * `stale`: files of the same session in the new directory that are older
 * copies and must be out of pi's way before the fork. */
export interface PiRebindPlan { source: string | null; stale: string[] }

/** The plan of a pi session's pending move (`--rebind-cwd`). pi 0.85.1
 * looks `--session-id` up among the current directory's sessions only and
 * would start an empty session on a miss; `--fork <file> --session-id <id>`
 * copies the history into the new directory under the same id (main.js
 * forkSessionOrExit, SessionManager.forkFrom) and leaves the old file as
 * it was.
 *
 * A file of the session in the new directory does not show that the move
 * was made. After a move from A to B and one back to A, A still holds the
 * file the session left there, without the turns made in B. The record
 * decides: `from` names the directories the registry and the
 * native-session file say the session is in, tried in order, and the
 * first that holds the session is the source. A file in the new directory
 * counts as the moved session only when it holds every entry of the
 * source (the fork landed and its record was lost, or turns followed it).
 * Any other is an older copy: it is listed as stale, and the source is
 * forked. pi refuses `--fork` with an id the directory already holds, so
 * the caller sets the stale files aside first (setAsidePiSession).
 *
 * With no source, a file in the new directory is the only copy and is
 * resumed as it is; with neither, the plan throws, because pi would start
 * an empty session under the same id. `agentDir` is the pi agent
 * directory the session's turns run with. */
export function piRebindPlan(id: string, from: string | null | ReadonlyArray<string | null | undefined>, to: string | undefined, agentDir: string | undefined): PiRebindPlan {
  if (to === undefined || agentDir === undefined) return { source: null, stale: [] };
  const sources = (typeof from === "string" || from === null ? [from] : from)
    .filter((directory): directory is string => typeof directory === "string" && resolve(directory) !== resolve(to));
  if (sources.length === 0) return { source: null, stale: [] };
  let source: string | null = null;
  for (const directory of sources) {
    source = sessionFile(piNativeSessionDir(agentDir, directory), id);
    if (source !== null) break;
  }
  const held = sessionFiles(piNativeSessionDir(agentDir, to), id);
  if (source === null) {
    if (held.length > 0) return { source: null, stale: [] };
    // No directory holds the session: pi would start an empty one under
    // the same id and the history would be lost without a message.
    throw new Error(`pi session ${id} has no session file in the directory it is moving from; refusing to start it empty`);
  }
  if (held.length === 0) return { source, stale: [] };
  const wanted = entryKeys(source);
  if (wanted === null) throw new Error(`pi session ${id}: the session file ${source} cannot be read; refusing to judge the copy in the new directory`);
  const stale = held.filter((path) => {
    const keys = entryKeys(path);
    return keys === null || [...wanted].some((key) => !keys.has(key));
  });
  return stale.length === held.length ? { source, stale } : { source: null, stale };
}

/** The source to fork on the turn that moves a pi session, or null
 * (piRebindPlan). Reads only. */
export function piRebindForkSource(id: string, from: string | null | ReadonlyArray<string | null | undefined>, to: string | undefined, agentDir: string | undefined): string | null {
  return piRebindPlan(id, from, to, agentDir).source;
}

/** The suffix of a session file codemux set aside. pi lists `*.jsonl`
 * only, so the renamed file is no session to it. */
export const PI_STALE_SUFFIX = ".codemux-stale-";

/** Renames an older copy of a moved session out of pi's way, beside
 * itself, as `<name>.jsonl.codemux-stale-<milliseconds>`. The content is
 * not changed, and a rename back restores the file. Returns the new path. */
export function setAsidePiSession(path: string, now: number = Date.now()): string {
  let aside = `${path}${PI_STALE_SUFFIX}${now}`;
  for (let n = 1; lstatSync(aside, { throwIfNoEntry: false }) !== undefined; n += 1) aside = `${path}${PI_STALE_SUFFIX}${now}-${n}`;
  renameSync(path, aside);
  return aside;
}

/** Whether the pending move of session `id` to `to` has been made: the
 * new directory holds the session, and no fork from the recorded
 * directories is still due (piRebindPlan). */
export function piMoveLanded(id: string, from: string | null | ReadonlyArray<string | null | undefined>, to: string, agentDir: string): boolean {
  if (!piSessionHeld(id, to, agentDir)) return false;
  try { return piRebindPlan(id, from, to, agentDir).source === null; } catch { return false; }
}

/** Whether `cwd`'s session directory holds session `id`. */
export function piSessionHeld(id: string, cwd: string, agentDir: string): boolean {
  return sessionFile(piNativeSessionDir(agentDir, cwd), id) !== null;
}

