/**
 * What a session has spent against its `--max-budget-usd`, kept beside the
 * session registry so the limit holds across turns and resumes.
 *
 * One file per session id, `session-spend/<id>.json` next to the registry
 * file, written atomically when a session process ends. It holds the
 * limit the session last ran under and the dollars charged so far. A
 * resume reads it and gives its meter what is left of the limit; a resume
 * with nothing left is refused before anything is spawned.
 *
 * The file is codemux's own state. A harness never reads it, and the
 * session's sandbox does not grant its directory.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageRefusalError } from "../validation.js";

/** The id the session announced to its caller (protocol.ts, buildEvent on
 * every `session_started`). A fresh session has no id before that. It is
 * taken from every announcement: the turn driver builds its own
 * (turn-driver-record.ts), and while only buildSessionStarted set it, a new
 * session of a turn-driver harness recorded no spend and Cursor's chat
 * record was never found (live on 2026-12-24, macOS, Cursor 2026.12.23). `costUsd` is
 * the cost the session's end event reported for this process (buildEvent), and
 * `turns` counts the turns this process started (every `turn_started`). */
export const SESSION_ANNOUNCED: { id: string | null; costUsd?: unknown; turns: number } = { id: null, turns: 0 };

export interface SessionSpend {
  limit_usd: number;
  spent_usd: number;
  /** Model requests the meter charged, over every process of the session. */
  requests: number;
  /** Set when a session process sent model requests and its cost is not
   * known, so `spent_usd` understates the spend: the reason. A resume
   * under a spend limit is refused while it is set (session-meter.ts). */
  unpriced?: string;
}

const ID_SHAPE = /^[A-Za-z0-9._:-]{1,200}$/;

export function sessionSpendPath(registryPath: string, id: string): string {
  if (!ID_SHAPE.test(id)) throw new Error(`session id is not a file name: ${JSON.stringify(id)}`);
  return join(dirname(registryPath), "session-spend", `${id}.json`);
}

/** The recorded spend of a session, or null when it has none. A record
 * that exists and cannot be read, or is not codemux's shape, is refused:
 * read as "nothing spent", it gave a resume the whole limit again
 * (review 30). */
export function readSessionSpend(registryPath: string, id: string): SessionSpend | null {
  const path = sessionSpendPath(registryPath, id);
  const unreadable = (why: string): UsageRefusalError => new UsageRefusalError(
    `session ${id}'s spend record cannot be read (${why}), so its spend limit cannot be kept; remove ${path} to count its spend from zero, or start a new session`);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw unreadable(error instanceof Error ? error.message : String(error));
  }
  let value: Partial<SessionSpend> | null;
  try { value = JSON.parse(text) as Partial<SessionSpend> | null; }
  catch { throw unreadable("it is not JSON"); }
  if (value === null || typeof value !== "object") throw unreadable("it is not an object");
  const { limit_usd, spent_usd, requests, unpriced } = value;
  if (typeof limit_usd !== "number" || typeof spent_usd !== "number" || !Number.isFinite(spent_usd) || spent_usd < 0) throw unreadable("it holds no valid spent_usd and limit_usd");
  if (unpriced !== undefined && (typeof unpriced !== "string" || unpriced === "")) throw unreadable("its unpriced mark is not a reason");
  return { limit_usd, spent_usd, requests: typeof requests === "number" && requests >= 0 ? requests : 0, ...(unpriced === undefined ? {} : { unpriced }) };
}

/** The record a resume under a spend limit starts from, or null on a new
 * session. Every carrier of a session's limit reads its record here, so a
 * record marked `unpriced` is refused on every harness alike: what is left
 * of a limit cannot be computed from a spend that is not known. */
export function resumeSessionSpend(registryPath: string, resumeId: string | undefined): SessionSpend | null {
  const before = resumeId !== undefined ? readSessionSpend(registryPath, resumeId) : null;
  if (before?.unpriced !== undefined) {
    throw new UsageRefusalError(
      `session ${resumeId}'s spend is unknown (${before.unpriced}), so its spend limit cannot be kept; resume it without --max-budget-usd, or start a new session`);
  }
  return before;
}

/** Records what a session process spent, at its end. Every carrier writes
 * its record here. `unknown` is why this process's spend is not fully
 * known (a response without a price, a record that could not be read), or
 * null: the record is then marked `unpriced`, and the returned lines say
 * that a resume under a limit is refused. `spentUsd` is the session's
 * total, `requests` what this process added. Never throws. */
export function recordProcessSpend(registryPath: string, id: string, before: SessionSpend | null,
  process_: { limitUsd: number; spentUsd: number; requests: number; unknown: string | null }): string[] {
  const failed = recordSessionSpend(registryPath, id, {
    limit_usd: process_.limitUsd, spent_usd: Number(process_.spentUsd.toFixed(6)), requests: (before?.requests ?? 0) + process_.requests,
    ...(process_.unknown === null ? {} : { unpriced: process_.unknown }),
  });
  return process_.unknown === null ? failed
    : [`codemux: the session's spend is unknown (${process_.unknown}), so its spend limit cannot be kept; a resume with --max-budget-usd is refused`, ...failed];
}

/** Ends a session's meter and prints its lines. Never throws: the session
 * calls it in its teardown, before its record is released and its homes
 * and sockets are cleaned, so a failure here is reported and the
 * teardown goes on (review 30). */
export async function endSessionMeter(meter: { end(): Promise<string[]> } | null | undefined,
  write: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); }): Promise<void> {
  try { for (const line of await meter?.end() ?? []) write(line); }
  catch (error) {
    try { write(`codemux: the session's spend reading could not be closed: ${error instanceof Error ? error.message : String(error)}`); }
    catch { /* a closed stderr: nothing can be reported */ }
  }
}

/** Writes the session's spend at the end of a session process. Never
 * throws: every caller runs in the session's teardown, where a throw
 * would replace the session's own error and skip the cleanup after it.
 * Returns the stderr line that reports a failed write, or nothing. */
export function recordSessionSpend(registryPath: string, id: string, spend: SessionSpend): string[] {
  try { writeSessionSpend(registryPath, id, spend); return []; }
  catch (error) {
    return [`codemux: the session's spend could not be recorded (${error instanceof Error ? error.message : String(error)}); a resume starts its limit from the last recorded amount`];
  }
}

export function writeSessionSpend(registryPath: string, id: string, spend: SessionSpend): void {
  const path = sessionSpendPath(registryPath, id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.${process.pid}.tmp`;
  writeFileSync(staged, `${JSON.stringify(spend)}\n`, { mode: 0o600 });
  renameSync(staged, path);
}
