/**
 * Cursor's spend limit on a TUI launch and on a session, kept from
 * Cursor's own chat records.
 *
 * A run keeps `--max-budget-usd` with a monitor over the run's chat
 * record (src/adapters/cursor-spend.ts): Cursor's backend makes the model
 * requests, so no meter can stand in front of them, and the record gains
 * one token count per request while the launch is alive. This module
 * keeps the limit the same way for the two launches that have no result
 * line to name the chat or to judge the run by.
 *
 * - A TUI launch names no chat. cursor-agent keeps a chat in
 *   `chats/<md5 of the working directory>/<chat id>`, so the launch's
 *   chats are those whose directory appears in its working directory's
 *   folder after the launch began. A chat another cursor-agent process
 *   starts in the same directory meanwhile counts too, so the limit errs
 *   toward stopping early; a chat that existed before and is resumed
 *   inside the TUI is not read. Only that one folder is listed. Listing
 *   every folder of the state root on every reading (4360 folders on the
 *   machine of the live run of 2026-12-24, macOS, Cursor 2026.12.23) took
 *   up to 22 s in one reading on a loaded machine: the limit of 0.01 USD
 *   was crossed by the second request and the TUI was stopped after the
 *   sixth, and the launch's closing reading held codemux for as long.
 * - A session's chat is the session's own id (the driver passes it to
 *   cursor-agent on every turn). Requests the chat held when this session
 *   process began were charged to the session's record by the processes
 *   before it, so only the later ones are priced here. The chat's
 *   directory is looked up until it is found, and kept from then on.
 *
 * Requests are priced as the run's monitor prices them during a run
 * (cursorRecordedUsage, list prices of the model the record names). The
 * limit is checked between model requests: the request that crosses it is
 * already paid. A model without a list price stops the launch, because
 * the limit cannot be kept over it.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { cursorListCost, cursorRecordedUsage } from "./adapters/cursor-spend.js";
import type { RecordBudgetReading, RecordBudgetStop } from "./claude-record-budget.js";
import { cursorChatDirectory, readCursorChatRecord } from "./cursor-chat-record.js";
import { errorText, UnreadableRecord } from "./spend-record-unreadable.js";

export const CURSOR_RECORD_POLL_MS = 1_000;
const MAX_DIRECTORIES = 100_000;

/** The names of the folders cursor-agent keeps a working directory's chats
 * in: the md5 of the path, as given and with its links resolved. */
export function cursorProjectFolders(cwd: string): string[] {
  const paths = [resolve(cwd)];
  try { paths.push(realpathSync(cwd)); } catch { /* a directory that is not there holds no chat */ }
  return [...new Set(paths.map((path) => createHash("md5").update(path).digest("hex")))];
}

/** The chat directories under the state root, `chats/<project>/<chat id>`: those of the named project folders, or of
 * every one. Without `before`, all of them. With it, those not in `before`, at most `limit`: the bound counts
 * the launch's own chats, after the older ones are left out (review 29). */
export function cursorChatDirectories(stateRoot: string, only?: readonly string[], before?: ReadonlySet<string> | null, limit = MAX_DIRECTORIES): string[] {
  const found: string[] = [];
  const chats = join(stateRoot, "chats");
  let projects: readonly string[];
  if (only !== undefined) projects = only;
  else try { projects = readdirSync(chats); } catch { return found; }
  for (const project of projects) {
    let ids: string[];
    try { ids = readdirSync(join(chats, project)); } catch { continue; }
    for (const id of ids) {
      const directory = join(chats, project, id);
      if (before?.has(directory) === true) continue;
      if (before != null && found.length >= limit) return found;
      found.push(directory);
    }
  }
  return found;
}

/** The list-price cost of a chat's requests after its first `skip`, or null when the record names no priced model. */
export function cursorChatCost(requests: readonly number[], skip: number, models: readonly string[], requested: string | undefined, ts: string): number | null {
  if (requests.length <= skip) return 0;
  const served = models.length === 1 ? models[0]! : null;
  const whole = cursorListCost(cursorRecordedUsage(requests, 0), requested, served, ts);
  if (whole === null) return null;
  if (skip === 0) return whole;
  const before = cursorListCost(cursorRecordedUsage(requests.slice(0, skip), 0), requested, served, ts);
  return before === null ? null : Math.max(0, whole - before);
}

export class CursorRecordBudget {
  stopped: RecordBudgetStop | null = null;
  private readonly before: Set<string> | null;
  private readonly startedAt = new Date().toISOString();
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: RecordBudgetReading = { spentUsd: 0, requests: 0, stopped: null, unpriced: null };
  private baseline: number | null = null;
  private sessionDirectory: string | null = null;
  private readonly record: UnreadableRecord;

  /** `chatId` names a session's chat; without one the launch's chats are those that appear after now
   * in `folders`, the chat folders of the launch's working directory (cursorProjectFolders). */
  constructor(readonly stateRoot: string, readonly limitUsd: number, readonly model: string | undefined, private readonly onStop: () => void,
    private readonly chatId: (() => string | null) | null = null, private readonly pollMs = CURSOR_RECORD_POLL_MS, private readonly folders?: readonly string[],
    graceMs?: number) {
    this.before = chatId === null ? new Set(cursorChatDirectories(stateRoot, folders)) : null;
    this.record = new UnreadableRecord(graceMs);
  }

  /** Why the last reading could not read a store, or null when it read them all. */
  get unreadable(): string | null { return this.record.reason; }

  start(): void {
    if (this.timer !== null) return;
    // A session's baseline is taken at its start: what the chat already holds was charged before.
    if (this.chatId !== null) this.sessionBaseline();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  private sessionBaseline(): number {
    if (this.baseline !== null) return this.baseline;
    const id = this.chatId?.() ?? null;
    if (id === null) return (this.baseline = 0); // a fresh session: nothing was charged before
    const record = readCursorChatRecord(cursorChatDirectory(this.stateRoot, id));
    return (this.baseline = record?.requests.length ?? 0);
  }

  private chats(): Array<{ directory: string; skip: number }> {
    if (this.before !== null) return cursorChatDirectories(this.stateRoot, this.folders, this.before).map((directory) => ({ directory, skip: 0 }));
    const skip = this.sessionBaseline();
    const id = this.chatId?.() ?? null;
    this.sessionDirectory ??= id === null ? null : cursorChatDirectory(this.stateRoot, id);
    return this.sessionDirectory === null ? [] : [{ directory: this.sessionDirectory, skip }];
  }

  /** The launch's chats as they stand. `unreadable` names a chat whose
   * store file exists and yields no record: its requests are not counted
   * in this reading, which then keeps the higher counts of the one before. */
  private read(): RecordBudgetReading {
    let spentUsd = 0, requests = 0, unpriced: string | null = null, unreadable: string | null = null;
    for (const { directory, skip } of this.chats()) {
      try { if (!lstatSync(directory).isDirectory()) continue; } catch { continue; }
      const record = readCursorChatRecord(directory);
      if (record === null) {
        if (lstatSync(join(directory, "store.db"), { throwIfNoEntry: false }) !== undefined) unreadable ??= `the chat store in ${directory} did not open`;
        continue;
      }
      const added = Math.max(0, record.requests.length - skip);
      if (added === 0) continue;
      requests += added;
      const cost = cursorChatCost(record.requests, skip, record.models, this.model, this.startedAt);
      if (cost === null) unpriced ??= record.models.join(", ") || this.model || "Cursor's default model, which the chat record did not name";
      else spentUsd += cost;
    }
    // A reading that skipped a chat is partial: it never gives back what an earlier reading counted.
    if (unreadable !== null) {
      spentUsd = Math.max(spentUsd, this.last.spentUsd);
      requests = Math.max(requests, this.last.requests);
      unpriced ??= this.last.unpriced;
    }
    return (this.last = { spentUsd: Number(spentUsd.toFixed(6)), requests, stopped: this.stopped, unpriced, unreadable });
  }

  /** A reading that notes whether the record could be read; a failed one keeps the counts of the reading before it. */
  private noted(): { now: RecordBudgetReading; lasting: boolean } {
    let now: RecordBudgetReading;
    try { now = this.read(); }
    catch (error) { now = this.last = { ...this.last, unreadable: errorText(error) }; }
    return { now, lasting: this.record.note(now.unreadable ?? null) };
  }

  /** One reading. Stops the launch once the limit is reached, a chat has
   * no list price, or a store has stayed unreadable for the grace time
   * (src/spend-record-unreadable.ts). */
  poll(): void {
    if (this.stopped !== null) return;
    const { now, lasting } = this.noted();
    const verdict: RecordBudgetStop | null = lasting || now.unpriced !== null ? "budget-unpriced" : now.spentUsd >= this.limitUsd ? "budget-limit" : null;
    if (verdict === null) return;
    this.stopped = verdict;
    this.halt();
    this.onStop();
  }

  private halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** The last reading, after the launch ended. */
  end(): RecordBudgetReading {
    this.halt();
    this.noted();
    return { ...this.last, stopped: this.stopped };
  }
}
