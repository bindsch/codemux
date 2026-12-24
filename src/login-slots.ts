/**
 * A cross-process concurrency cap made of lock files in one directory.
 *
 * The directory holds at most `limit` slot files, `slot-0` to
 * `slot-<limit-1>`. Each holds one record: the owner's pid, the owner's
 * process start token, and a random nonce. Invariants:
 *
 * - A slot is taken by `link(2)` of a fully written private file onto the
 *   slot name. The link either creates the slot with its whole record or
 *   fails because the slot exists, so no reader sees a partial record.
 * - A slot is free again when its owner removes it, or when its owner is
 *   dead: the pid is gone, or the pid now belongs to a process with another
 *   start token (a reused pid). Age alone never frees a slot whose record
 *   can be read. A file that is not a record is ignored after
 *   UNREADABLE_SLOT_STALE_MS, so a foreign file cannot hold a slot forever.
 * - A dead owner's slot is reclaimed by renaming it away and comparing the
 *   moved record with the one that was judged dead. A record that differs
 *   belongs to a live owner that took the slot in between and is linked
 *   back. Two processes that reclaim the same slot in the same instant can
 *   therefore admit one launch more than the limit; they cannot corrupt a
 *   record or block the slot.
 * - A record the reclaimer moved and found to be another, live owner's goes
 *   back to its slot, or to any free slot when that one was taken meanwhile.
 * - Only the owner removes its own record on release (the nonce is checked).
 *   An owner that does not find its record at release (a reclaimer holds it
 *   for an instant) leaves a `.released-<pid>-<nonce>` marker instead, and a
 *   record with such a marker is free, wherever it is put back.
 * - A slot's modification time is the time it was taken, never the time its
 *   owner started to wait: the private file's time is set just before each
 *   link, and the owner sets it again at once and every SLOT_HEARTBEAT_MS.
 *   Where a live pid's start token cannot be compared (the process table
 *   cannot be read, or the record has no token), a record that says its
 *   owner does so and is older than UNVERIFIED_SLOT_STALE_MS is free: the
 *   pid belongs to another process now.
 */
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pidProbeAlive, readProcessTable, type ProcessTable } from "./process-table.js";

export const UNREADABLE_SLOT_STALE_MS = 60_000;
/** How often a waiter re-reads the process table to detect a reused pid. */
export const SLOT_TABLE_RECHECK_MS = 60_000;
/** How often an owner sets its record's modification time. */
export const SLOT_HEARTBEAT_MS = 10_000;
/** The age past which a record whose owner cannot be identified is free. */
export const UNVERIFIED_SLOT_STALE_MS = 300_000;
const DEFAULT_POLL_MS = 500;

/** `beats`: the owner keeps the record's modification time current. */
export interface SlotRecord { pid: number; start: string; nonce: string; beats?: true }
export interface SlotHandle { path: string; release(): void }
export interface SlotTimeout { timedOut: true; inUse: number }

export interface AcquireSlotOptions {
  directory: string;
  /** Slots available, 1 or more. */
  limit: number;
  /** How long to wait for a slot before giving up. */
  waitMs: number;
  /** Called once, before the first wait, with the slots held by live owners. */
  onWait?: (inUse: number) => void;
  pollMs?: number;
  /** Test seams: the owner identity, the liveness probe, the process table. */
  owner?: { pid: number; start: string };
  alive?: (pid: number) => boolean;
  table?: () => ProcessTable;
}

/** Parse a slot record; null for anything that is not one. */
export function parseSlotRecord(text: string): SlotRecord | null {
  try {
    const value = JSON.parse(text) as Partial<SlotRecord> | null;
    if (typeof value !== "object" || value === null) return null;
    if (!Number.isSafeInteger(value.pid) || typeof value.start !== "string" || typeof value.nonce !== "string") return null;
    return { pid: value.pid as number, start: value.start, nonce: value.nonce, ...(value.beats === true ? { beats: true as const } : {}) };
  } catch {
    return null;
  }
}

const removeQuietly = (path: string): void => { try { unlinkSync(path); } catch { /* already gone */ } };

/** Remove the private files a killed waiter left: names carry the pid. */
function sweepLeftovers(directory: string, alive: (pid: number) => boolean): void {
  for (const name of readdirSync(directory)) {
    const match = /^\.(?:claim|tomb|released)-(\d+)-/.exec(name);
    if (match !== null && !alive(Number(match[1]))) removeQuietly(join(directory, name));
  }
}

/** Take one of `limit` slots, waiting up to `waitMs`. */
export async function acquireSlot(options: AcquireSlotOptions): Promise<SlotHandle | SlotTimeout> {
  const { directory, limit } = options;
  const alive = options.alive ?? pidProbeAlive;
  const readTable = options.table ?? readProcessTable;
  const owner = options.owner ?? { pid: process.pid, start: readTable().get(process.pid)?.start ?? "" };
  const record: SlotRecord = { pid: owner.pid, start: owner.start, nonce: randomUUID(), beats: true };
  const text = `${JSON.stringify(record)}\n`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  sweepLeftovers(directory, alive);
  const claim = join(directory, `.claim-${owner.pid}-${record.nonce}`);
  writeFileSync(claim, text, { mode: 0o600, flag: "wx" });
  const deadline = performance.now() + options.waitMs;
  let table: ProcessTable | null = null;
  let tableAt = -Infinity;
  // The table is read only under contention, and at most once per interval.
  const startOf = (pid: number): string | undefined => {
    if (performance.now() - tableAt >= SLOT_TABLE_RECHECK_MS) { table = readTable(); tableAt = performance.now(); }
    return table?.get(pid)?.start;
  };
  const ownerDead = (path: string, raw: string): boolean => {
    const holder = parseSlotRecord(raw);
    if (holder === null) {
      try { return Date.now() - statSync(path).mtimeMs > UNREADABLE_SLOT_STALE_MS; } catch { return false; }
    }
    if (!alive(holder.pid)) return true;
    const marker = releasedMarker(directory, holder);
    if (marker !== null && existsSync(marker)) return true;
    const start = holder.start === "" ? undefined : startOf(holder.pid);
    if (start !== undefined) return start !== holder.start;
    // No token to compare: only the record's age tells a reused pid.
    if (holder.beats !== true) return false;
    try { return Date.now() - statSync(path).mtimeMs > UNVERIFIED_SLOT_STALE_MS; } catch { return false; }
  };
  const reclaim = (path: string, seen: string): boolean => {
    const tomb = join(directory, `.tomb-${owner.pid}-${randomUUID()}`);
    try { renameSync(path, tomb); } catch { return false; }
    let moved: string | null = null;
    try { moved = readFileSync(tomb, "utf8"); } catch { /* treated as a mismatch */ }
    if (moved !== seen) {
      // Another owner's record: back to its slot, or to a free one.
      const others = moved !== null && parseSlotRecord(moved) !== null
        ? Array.from({ length: limit }, (_, index) => join(directory, `slot-${index}`)) : [];
      for (const target of [path, ...others]) {
        try { linkSync(tomb, target); break; } catch { /* taken: the next one */ }
      }
    } else {
      const marker = releasedMarker(directory, parseSlotRecord(seen));
      if (marker !== null) removeQuietly(marker);
    }
    removeQuietly(tomb);
    return moved === seen;
  };
  const take = (path: string): boolean => {
    // link(2) keeps the file's modification time, and the claim was written
    // before the wait. The time is set at each attempt, so a slot's age is
    // the time it was taken, however long its owner waited.
    const now = new Date();
    try { utimesSync(claim, now, now); linkSync(claim, path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  let announced = false;
  try {
    for (;;) {
      let inUse = 0;
      for (let index = 0; index < limit; index++) {
        const path = join(directory, `slot-${index}`);
        if (take(path)) return slotHandle(directory, path, record);
        let raw: string;
        try { raw = readFileSync(path, "utf8"); } catch { continue; }
        if (ownerDead(path, raw) && reclaim(path, raw) && take(path)) return slotHandle(directory, path, record);
        inUse++;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { timedOut: true, inUse };
      if (!announced) { announced = true; options.onWait?.(inUse); }
      // Jitter keeps a batch of waiters from polling in step.
      const poll = options.pollMs ?? DEFAULT_POLL_MS;
      await Bun.sleep(Math.max(1, Math.min(remaining, poll * (0.75 + Math.random() / 2))));
    }
  } finally {
    removeQuietly(claim);
  }
}

/** The marker an owner leaves when it releases a record it cannot find;
 * null for a record whose nonce is not one this module writes. */
function releasedMarker(directory: string, record: SlotRecord | null): string | null {
  return record !== null && /^[0-9a-f-]{36}$/.test(record.nonce) ? join(directory, `.released-${record.pid}-${record.nonce}`) : null;
}

function slotHandle(directory: string, path: string, record: SlotRecord): SlotHandle {
  const mine = (candidate: string): boolean => {
    try { return parseSlotRecord(readFileSync(candidate, "utf8"))?.nonce === record.nonce; } catch { return false; }
  };
  const named = (pattern: RegExp): string | null => {
    let names: string[] = [];
    try { names = readdirSync(directory); } catch { /* no directory, no record */ }
    return names.filter((name) => pattern.test(name)).map((name) => join(directory, name)).find(mine) ?? null;
  };
  /** Where the record is: its slot, or the one a reclaimer put it back in. */
  const current = (): string | null => mine(path) ? path : named(/^slot-\d+$/);
  const touch = (): void => {
    const at = current();
    const now = new Date();
    if (at !== null) try { utimesSync(at, now, now); } catch { /* moved again */ }
  };
  // The first heartbeat is now, not one interval away.
  touch();
  const beat = setInterval(touch, SLOT_HEARTBEAT_MS);
  beat.unref();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(beat);
    process.off("exit", release);
    // In a slot: removed. With a reclaimer for an instant: the marker
    // frees it wherever it is put back. In neither: it was reclaimed.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const at = current();
        if (at !== null) { unlinkSync(at); return; }
        if (named(/^\.tomb-/) !== null) { writeFileSync(releasedMarker(directory, record)!, "", { mode: 0o600 }); return; }
      } catch { /* the slot or the directory is gone */ }
    }
  };
  // A signaled run leaves through process.exit, past every finally block.
  process.on("exit", release);
  return { path, release };
}
