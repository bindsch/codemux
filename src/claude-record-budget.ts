/**
 * The spend limit of a Claude Code TUI launch on Claude Code's own login,
 * kept from Claude Code's own record of the launch.
 *
 * Claude Code applies `--max-budget-usd` to `--print` only. On its own
 * login no meter stands in front of it: the refresh guard's proxy
 * (src/claude-refresh-guard-proxy.ts) is a byte tunnel that does not open
 * TLS, so it cannot read a response's usage, and it serves headless
 * launches only. Claude Code does write each conversation to a record,
 * `<config dir>/projects/<cwd name>/<session id>.jsonl`, and each assistant
 * message there carries the model and the token counts of its request.
 *
 * The monitor reads those records every POLL_MS and prices each request at
 * codemux's list price for the model it names (src/complete/prices.ts).
 * Once the sum reaches the limit, or a request names a model without a
 * list price, it stops the TUI process codemux started
 * (stopGuardedChildren). The limit is checked between model requests: the
 * request that crosses it is already paid, and a request sent before the
 * next reading is in flight when the TUI stops. The figure is a list-price
 * estimate, not the provider's bill. Cache writes are priced at the
 * table's one cache-write rate.
 *
 * Which records are the launch's: every record file that appears in the
 * working directory's project directory after the launch began, with the
 * subagent records under it. The TUI's first conversation and each one
 * started inside it (`/clear`) get a new file. Codemux cannot tell those
 * from the record of another Claude Code process started in the same
 * directory during the launch, so that one counts too: the limit errs
 * toward stopping early. A record that existed before the launch is not
 * read, so a conversation resumed inside the TUI (`/resume`) is outside
 * the limit.
 *
 * Nothing of the login is read: only record files under `projects/`.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { estimateCost, priceFor } from "./complete/prices.js";
import { errorText, UnreadableRecord } from "./spend-record-unreadable.js";

export const CLAUDE_RECORD_POLL_MS = 1_000;
/** A record line past this size is not a message codemux can price; the file is then unreadable to the monitor. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 10_000;

export type RecordBudgetStop = "budget-limit" | "budget-unpriced";

export interface ClaudeRecordedRequest { model: string; input: number; cacheRead: number; cacheWrite: number; output: number;
  /** A count of the record is missing or is not a count: the request cannot be priced. Its counts here are then not the request's. */
  uncounted?: true }

const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The request one record line describes: an assistant message with a
 * message id, a model and a usage block. Null for every other line.
 * Claude Code writes one line per content block of a message, each with
 * the message's id; the caller keeps the last one per id. */
export function claudeRecordedRequest(line: string): { id: string; request: ClaudeRecordedRequest } | null {
  if (!line.includes('"usage"')) return null;
  let entry: unknown;
  try { entry = JSON.parse(line); } catch { return null; }
  if (entry === null || typeof entry !== "object" || (entry as { type?: unknown }).type !== "assistant") return null;
  const message = (entry as { message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> } }).message;
  if (!message || typeof message.id !== "string" || message.id === "" || typeof message.model !== "string" ||
      message.usage === null || typeof message.usage !== "object") return null;
  // Claude Code's own placeholder messages (an interrupted turn, an API error) made no request.
  if (message.model === "<synthetic>") return null;
  const usage = message.usage;
  // A cache count is left out of a record that used no cache; the other two are always stated.
  const cache = (value: unknown): number | null => (value === undefined ? 0 : count(value));
  const input = count(usage.input_tokens), output = count(usage.output_tokens);
  const cacheRead = cache(usage.cache_read_input_tokens), cacheWrite = cache(usage.cache_creation_input_tokens);
  // A count that is missing or invalid is not zero tokens: priced as zero, the request cost nothing against the limit.
  const uncounted = input === null || output === null || cacheRead === null || cacheWrite === null;
  return { id: message.id, request: { model: message.model, input: input ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0, output: output ?? 0,
    ...(uncounted ? { uncounted: true as const } : {}) } };
}

/** The list-price sum of the recorded requests, the first model without a
 * list price, and (`uncounted`, set only then) the model of the first
 * request whose record states no valid token counts. */
export function claudeRecordedSpend(requests: Iterable<ClaudeRecordedRequest>): { spentUsd: number; requests: number; unpriced: string | null; uncounted?: string } {
  let spentUsd = 0, requests_ = 0, unpriced: string | null = null, uncounted: string | undefined;
  for (const request of requests) {
    requests_ += 1;
    if (request.uncounted === true) { uncounted ??= request.model; continue; }
    const price = priceFor(request.model, null);
    if (price === null) { unpriced ??= request.model; continue; }
    spentUsd += estimateCost({ input: request.input, cacheRead: request.cacheRead, cacheWrite: request.cacheWrite, output: request.output }, price);
  }
  return { spentUsd: Number(spentUsd.toFixed(6)), requests: requests_, unpriced, ...(uncounted === undefined ? {} : { uncounted }) };
}

interface Tracked { offset: number; carry: string; /** Set once a line of the file was dropped unread. */ lost?: string }

/** The record files of a project directory: its own `.jsonl` files and
 * each conversation's `subagents/*.jsonl`. Without `before`, all of them.
 * With it, those not in `before`, at most `limit`: the bound is on the
 * launch's own records, counted after the older ones are left out. Applied
 * to the directory listing first, it left the launch's record unread in a
 * project directory with more entries than the bound (review 29). */
export function claudeRecordFiles(projectDir: string, before?: ReadonlySet<string>, limit = MAX_FILES): string[] {
  const found: string[] = [];
  let entries: string[];
  try { entries = readdirSync(projectDir); } catch { return found; }
  const full = (): boolean => before !== undefined && found.length >= limit;
  const take = (path: string): void => { if (before?.has(path) !== true && !full()) found.push(path); };
  for (const name of entries) {
    if (full()) break;
    const path = join(projectDir, name);
    if (name.endsWith(".jsonl")) { take(path); continue; }
    let agents: string[];
    try { agents = readdirSync(join(path, "subagents")); } catch { continue; }
    for (const agent of agents) if (agent.endsWith(".jsonl")) take(join(path, "subagents", agent));
  }
  return found;
}

export interface RecordBudgetReading { spentUsd: number; requests: number; stopped: RecordBudgetStop | null; unpriced: string | null;
  /** Why the last reading could not read a record that exists; the limit was then not kept. */
  unreadable?: string | null;
  /** The model of a request whose record states no valid token counts; the limit was then not kept. */
  uncounted?: string }

export class ClaudeRecordBudget {
  stopped: RecordBudgetStop | null = null;
  private readonly before: Set<string>;
  private readonly tracked = new Map<string, Tracked>();
  private readonly requests = new Map<string, ClaudeRecordedRequest>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly record: UnreadableRecord;

  /** Takes the list of the records that exist now: none of them is the launch's. */
  constructor(readonly projectDir: string, readonly limitUsd: number, private readonly onStop: () => void, private readonly pollMs = CLAUDE_RECORD_POLL_MS,
    graceMs?: number) {
    this.before = new Set(claudeRecordFiles(projectDir));
    this.record = new UnreadableRecord(graceMs);
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  /** Reads what the launch's records gained since the last reading.
   * Returns why a record that exists could not be read, or null. A record
   * line past MAX_LINE_BYTES is dropped unread, so its file stays
   * unreadable from then on. */
  private read(): string | null {
    let unreadable: string | null = null;
    for (const path of claudeRecordFiles(this.projectDir, this.before)) {
      const state = this.tracked.get(path) ?? { offset: 0, carry: "" };
      this.tracked.set(path, state);
      if (state.lost !== undefined) { unreadable ??= state.lost; continue; }
      let fd: number | undefined;
      try {
        // A record is a regular file of Claude Code's own; a link there is not read.
        // The open is non-blocking and follows no link, and the type is read from the descriptor:
        // a FIFO put at the name after the look above would block a plain open.
        if (!lstatSync(path).isFile()) { unreadable ??= `${path} is not a regular file`; continue; }
        fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        const opened = fstatSync(fd);
        if (!opened.isFile()) { unreadable ??= `${path} is not a regular file`; continue; }
        const size = opened.size;
        if (size <= state.offset) continue;
        const chunk = Buffer.alloc(Math.min(size - state.offset, MAX_LINE_BYTES));
        const got = readSync(fd, chunk, 0, chunk.length, state.offset);
        state.offset += got;
        const text = state.carry + chunk.subarray(0, got).toString("utf8");
        const end = text.lastIndexOf("\n");
        state.carry = end === -1 ? text : text.slice(end + 1);
        if (Buffer.byteLength(state.carry) > MAX_LINE_BYTES) {
          state.carry = "";
          unreadable ??= state.lost = `${path} holds a line past ${MAX_LINE_BYTES} bytes`;
        }
        if (end === -1) continue;
        for (const line of text.slice(0, end).split("\n")) {
          const found = claudeRecordedRequest(line);
          // The id is the provider's, unique across conversations; the file keys it anyway.
          if (found !== null) this.requests.set(`${path}\n${found.id}`, found.request);
        }
      } catch (error) {
        // A record removed since the listing holds nothing; any other failure is read again on the next reading.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable ??= errorText(error);
      }
      finally { if (fd !== undefined) closeSync(fd); }
    }
    return unreadable;
  }

  reading(): RecordBudgetReading {
    return { ...claudeRecordedSpend(this.requests.values()), stopped: this.stopped, unreadable: this.record.reason };
  }

  /** One reading. Stops the launch once the limit is reached, a request
   * has no list price, or a record has stayed unreadable for the grace
   * time (src/spend-record-unreadable.ts). */
  poll(): void {
    if (this.stopped !== null) return;
    const lasting = this.record.note(this.read());
    const now = claudeRecordedSpend(this.requests.values());
    const verdict: RecordBudgetStop | null = lasting || now.unpriced !== null || now.uncounted !== undefined ? "budget-unpriced" : now.spentUsd >= this.limitUsd ? "budget-limit" : null;
    if (verdict === null) return;
    this.stopped = verdict;
    this.halt();
    this.onStop();
  }

  private halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** The last reading, after the TUI exited. */
  end(): RecordBudgetReading {
    this.halt();
    this.record.note(this.read());
    return this.reading();
  }
}

/** What the monitor read over a TUI launch, as stderr lines. */
export function recordBudgetLines(harness: string, reading: RecordBudgetReading, limitUsd: number): string[] {
  const lines = [`codemux: ${harness} record: ${reading.requests} model request(s); spent ${reading.spentUsd} of ${limitUsd} USD at list prices`];
  if (reading.unreadable != null) {
    lines.push(`codemux: ${harness} record could not be read (${reading.unreadable}), so the spend limit was not kept` +
      (reading.stopped === null ? "" : "; the TUI was stopped"));
  } else if (reading.uncounted !== undefined) {
    lines.push(`codemux: the record of a request served by ${reading.uncounted} states no valid token counts, so the request cannot be priced and the spend limit cannot be kept` +
      (reading.stopped === null ? "" : "; the TUI was stopped"));
  } else if (reading.stopped === "budget-unpriced" || reading.unpriced !== null) {
    lines.push(`codemux: a request was served by ${reading.unpriced}, which has no list price codemux can apply, so the spend limit cannot be kept` +
      (reading.stopped === null ? "" : "; the TUI was stopped"));
  } else if (reading.stopped === "budget-limit") {
    lines.push(`codemux: the TUI launch reached its spend limit of ${limitUsd} USD; the TUI was stopped`);
  } else if (reading.spentUsd >= limitUsd) {
    lines.push(`codemux: the TUI launch reached its spend limit of ${limitUsd} USD; its last request crossed it`);
  }
  if (reading.requests === 0) lines.push(`codemux: ${harness} recorded no model request for this launch, so the spend limit was not kept`);
  return lines;
}
