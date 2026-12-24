/**
 * The served model and the spend limit of a Cursor run, from Cursor's own
 * record of the run.
 *
 * Cursor has no spend limit flag, and its model requests are made by
 * Cursor's backend, so no provider meter can sit in front of them. The
 * stream reports token counts once, on the result line. Live on
 * 2026-12-13 (Cursor 2026.12.10) no run printed a per-request usage frame,
 * though the bundle holds a writer for one. The run's chat record does
 * grow during the run: after each model request Cursor's backend sends a
 * conversation state that records the tokens the request used, and the
 * client stores it (src/cursor-chat-record.ts).
 *
 * With --max-budget-usd the monitor below is the run's stdout sink. It
 * reads the chat record every POLL_MS, estimates the spend of the
 * requests recorded so far, and stops cursor-agent once the estimate
 * reaches the limit. The limit is checked between model requests: the
 * request that crosses it is already paid, and a request sent before the
 * next reading is in flight when cursor-agent stops.
 *
 * The record gives one count per request, the prompt and the reply
 * together, with no split between cached and uncached tokens. The
 * estimate during the run prices the first request as a cache read,
 * except the caller's own prompt (one token per three bytes, rounded up),
 * which is priced as uncached input: Cursor serves its own system prompt
 * and tool definitions from cache, and live on 2026-12-13 a run of four
 * requests reported 99738 of its 99750 input tokens as cache reads. Each
 * later request is a cache read of the tokens the request before it used
 * plus uncached input for the rest. A reply's tokens are in that count at
 * the input price, so the estimate is low where replies are long, and low
 * on a first request Cursor did not serve from cache. A run that finishes
 * is judged on its own counts instead: the result line's input, cached
 * and output tokens at list prices. Before this rule the first request
 * was priced as all uncached: 0.0498 USD for a request the run's own
 * counts priced at 0.005, so a limit under 0.05 USD stopped every run
 * after one request.
 *
 * Prices are codemux's list prices for the provider model the Cursor id
 * names (src/cost-estimate.ts, cursorListPriceModel). A run whose model
 * has none is stopped the same way, because the limit cannot be kept over
 * it; a requested model without one is refused before the launch. The
 * figure is a list-price estimate, not Cursor's bill.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { answerBlockFields } from "../answer-complete.js";
import { estimateCallCost } from "../cost-estimate.js";
import { cursorChatDirectory, cursorChatId, readCursorChatRecord, type CursorChatRecord } from "../cursor-chat-record.js";
import type { StdoutSink } from "../process-runner.js";
import { appendDiagnostic, boundResultEnvelope, emptyUsage, safeTokenSum } from "../result-envelope/common.js";
import { CURSOR_ANSWER_FIELD } from "../result-envelope/cursor.js";
import type { RunContext } from "../run-context.js";
import { errorText, UnreadableRecord } from "../spend-record-unreadable.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { UsageRefusalError } from "../validation.js";

const POLL_MS = 250;
export type CursorSpendStop = "budget-limit" | "budget-unpriced";

const PROBE_USAGE: ResultUsageBlock = { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, total_tokens: 2, cost_usd: null };

/** The list-price sum of a usage block, or null without a price or a complete count. */
export function cursorListCost(usage: ResultUsageBlock, requested: string | undefined, served: string | null, ts: string): number | null {
  return estimateCallCost({ ts, agent: "cursor", model: requested ?? null, model_effective: served, provider: "default", usage, exit_code: 0 });
}

/** Refuses a spend limit over a requested model without a list price. A
 * run without a model is not refused: its model is known after its first
 * request. */
export function assertCursorBudgetModel(model: string | undefined, now = new Date().toISOString()): void {
  if (model === undefined || model === "auto") return;
  if (cursorListCost(PROBE_USAGE, model, null, now) !== null) return;
  throw new UsageRefusalError(
    `cursor keeps --max-budget-usd at codemux's list prices, and model '${model}' has none; name a model with a list price or drop the limit`);
}

/** Bytes of prompt text counted as one token in the first request's estimate. */
const PROMPT_BYTES_PER_TOKEN = 3;

/** The usage block the recorded requests are priced as during the run
 * (the file comment gives the rule). `promptBytes` is the size of the
 * caller's prompt, the uncached part of the first request. A request that
 * used fewer tokens than the one before it (a summarized conversation) is
 * all uncached. */
export function cursorRecordedUsage(requests: readonly number[], promptBytes: number): ResultUsageBlock {
  let input = 0, cached = 0;
  requests.forEach((used, index) => {
    if (index === 0) {
      const own = Math.min(used, Math.ceil(Math.max(0, promptBytes) / PROMPT_BYTES_PER_TOKEN));
      input += own; cached += used - own;
      return;
    }
    const before = requests[index - 1]!;
    if (used >= before) { input += used - before; cached += before; } else input += used;
  });
  return { input_tokens: input, output_tokens: 0, cached_input_tokens: cached, total_tokens: safeTokenSum(input, cached), cost_usd: null };
}

const servedOf = (record: CursorChatRecord | null): string | null => record !== null && record.models.length === 1 ? record.models[0]! : null;

/** The stdout sink of a Cursor run with --max-budget-usd. It owns stdin
 * (a sink with `start` does): the prompt, then the close. */
export class CursorSpendMonitor implements StdoutSink {
  /** Set once the monitor stopped the run. */
  stopped: CursorSpendStop | null = null;
  chat: string | null = null;
  readonly startedAt = new Date().toISOString();
  private capture = "";
  private bytes = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopRun: (() => void) | undefined;
  private directory: string | null = null;
  private lastStamp = "";
  private readonly record: UnreadableRecord;
  /** Why the last reading could not read the store, or null when it read it. */
  get unreadable(): string | null { return this.record.reason; }

  constructor(readonly limitUsd: number, readonly model: string | undefined, private readonly stdinInput: string | null,
    readonly stateRoot: string, private readonly pollMs = POLL_MS,
    /** The size of the caller's prompt, the uncached part of the first request's estimate. */
    readonly promptBytes = Buffer.byteLength(stdinInput ?? ""), graceMs?: number) {
    this.record = new UnreadableRecord(graceMs);
  }

  start(write: (line: string) => void, end: () => void, _abort: () => void, _cwd?: string, stop?: () => void): void {
    this.stopRun = stop;
    if (this.stdinInput !== null) write(this.stdinInput);
    end();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }
  push(chunk: string): void { this.capture += chunk; this.bytes += Buffer.byteLength(chunk); }
  finish(): string { this.halt(); return this.capture; }
  keptBytes(): number { return this.bytes; }
  closeProtocol(): void { this.halt(); }
  terminateProtocol(): void { this.halt(); }
  private halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** The chat record as it stands; null while the stream named no chat or no record is readable. */
  read(): CursorChatRecord | null {
    // The first complete frame names the chat (the init frame's session_id).
    this.chat ??= cursorChatId(this.capture.slice(0, this.capture.lastIndexOf("\n") + 1));
    if (this.chat === null) return null;
    this.directory ??= cursorChatDirectory(this.stateRoot, this.chat);
    return readCursorChatRecord(this.directory);
  }

  /** Size and time of the store's files: a reading is taken only when they changed. */
  private stamp(): string {
    if (this.directory === null) return "";
    return ["store.db", "store.db-wal"].map((name) => {
      const file = statSync(join(this.directory!, name), { throwIfNoEntry: false });
      return file ? `${file.size}:${file.mtimeMs}` : "";
    }).join("|");
  }

  /** One reading. A failed one is read again on the next tick, and the
   * run's own counts decide a run that finished. A store whose files exist
   * and that stays unreadable for the grace time
   * (src/spend-record-unreadable.ts) stops cursor-agent: the limit cannot
   * be kept from a record codemux cannot read. */
  poll(): void {
    if (this.stopped !== null) return;
    let verdict: CursorSpendStop | null = null;
    try {
      // The stamp is taken before the read and kept as taken (review 25):
      // a request Cursor writes during or after the read changes the next
      // stamp, so the next tick reads it. A stamp taken after the read
      // would mark that unseen request as read.
      const before = this.stamp();
      if (this.directory !== null && before === this.lastStamp && !this.record.pending) return;
      const record = this.read();
      if (record === null) {
        // No store file yet: nothing is recorded. A store that is there and yields no record is unreadable.
        if (this.stamp() !== "|" && this.directory !== null && this.record.note("Cursor's chat store did not open")) verdict = "budget-unpriced";
      } else {
        this.record.note(null);
        this.lastStamp = before;
        if (record.requests.length === 0) return;
        const cost = cursorListCost(cursorRecordedUsage(record.requests, this.promptBytes), this.model, servedOf(record), this.startedAt);
        verdict = cost === null ? "budget-unpriced" : cost >= this.limitUsd ? "budget-limit" : null;
      }
    } catch (error) {
      if (this.record.note(errorText(error))) verdict = "budget-unpriced";
    }
    if (verdict === null) return;
    this.stopped = verdict;
    this.halt();
    this.stopRun?.();
  }
}

export const CURSOR_SPEND_SINK_REFUSAL =
  "cursor keeps --max-budget-usd through its run's stdout sink, which this run already uses";

/** Gives a run with --max-budget-usd its monitor. `model` is the id the
 * launch passes to cursor-agent (the effort tier included). */
export function attachCursorSpendMonitor(context: RunContext, request: RunRequest, model: string | undefined,
  stdinInput: string | null, stateRoot: string): RunContext {
  if (request.maxBudgetUsd === undefined) return context;
  if (context.stdoutSink !== undefined) throw new Error(CURSOR_SPEND_SINK_REFUSAL);
  context.stdoutSink = context.cursorSpend = new CursorSpendMonitor(request.maxBudgetUsd, model, stdinInput, stateRoot, POLL_MS,
    Buffer.byteLength(request.prompt));
  return context;
}

interface Verdict { failure: CursorSpendStop | null; diagnostic: string | null; budget: NonNullable<CodemuxResultBlock["budget"]> }

/** `answered`: the run ended as a success. */
function verdict(monitor: CursorSpendMonitor, usage: ResultUsageBlock | null, record: CursorChatRecord | null, answered = false): Verdict {
  const served = servedOf(record), requests = record?.requests.length ?? 0;
  const limit = monitor.limitUsd;
  // A run that failed before it reported or recorded any tokens has nothing
  // to judge. One that answered spent where neither its result nor its chat
  // record shows, so its limit was not kept (as on Kimi and Antigravity).
  if (usage === null) {
    const unread = monitor.stopped === null && answered;
    return { failure: unread ? "budget-unpriced" : monitor.stopped,
      diagnostic: unread ? "codemux: the run answered, and neither its result nor Cursor's chat record states its token counts, so the spend limit was not kept" : null,
      budget: { limit_usd: limit, spent_usd: 0, cost_source: "price-table", requests } };
  }
  const cost = cursorListCost(usage, monitor.model, served, monitor.startedAt);
  const failure: CursorSpendStop | null = cost === null ? "budget-unpriced" : cost >= limit ? "budget-limit" : monitor.stopped;
  const named = served ?? monitor.model ?? "Cursor's default model, which the chat record did not name";
  const diagnostic = failure === null ? null
    : failure === "budget-unpriced"
      ? `codemux: the run was served by ${named}, which has no list price codemux can apply to its token counts, so the spend limit cannot be kept${monitor.stopped ? "; cursor was stopped" : ""}`
      : `codemux: the run reached its spend limit of ${limit} USD (${cost ?? 0} USD at list prices over ${requests} model request(s))` +
        (monitor.stopped ? "; cursor was stopped" : "; the last request crossed it");
  return { failure, diagnostic, budget: { limit_usd: limit, spent_usd: cost ?? 0, cost_source: "price-table", requests } };
}

/** The result of a run the monitor stopped. cursor-agent printed no
 * result line, so the envelope is codemux's: an error, the reason, and
 * the codemux block with the usage the recorded requests were priced as. */
export function cursorStoppedResult(result: RunResult, request: RunRequest, monitor: CursorSpendMonitor): RunResult {
  const stream = result.stdout;
  const record = monitor.read();
  const recorded = record !== null && record.requests.length > 0 ? cursorRecordedUsage(record.requests, monitor.promptBytes) : null;
  const usage = recorded ?? emptyUsage();
  const served = servedOf(record);
  const read = verdict(monitor, recorded, record);
  const diagnostic = read.diagnostic ?? (monitor.unreadable !== null
    ? `codemux: Cursor's chat record could not be read (${monitor.unreadable}), so the spend limit was not kept; cursor was stopped`
    : "codemux: cursor was stopped at its spend limit");
  const codemux: CodemuxResultBlock = {
    agent: "cursor", labels: request.labels ?? null, model_alias: request.modelAlias ?? null, model: request.model ?? null,
    served_model: served, usage, session_id: monitor.chat, recording: null, failure_code: read.failure ?? monitor.stopped,
    ...answerBlockFields(null), budget: read.budget,
  };
  const stopped: RunResult = { ...result, success: false, exitCode: 1, usage, scanSurface: stream,
    ...(served === null ? {} : { servedModel: served }), stderr: appendDiagnostic(result.stderr, diagnostic),
    stdout: request.resultJson ? `${JSON.stringify({ [CURSOR_ANSWER_FIELD]: "", is_error: true, error: diagnostic, usage, codemux })}\n` : "" };
  return request.resultJson ? boundResultEnvelope("cursor", stopped, usage, served) : stopped;
}

/** Applies the chat record to a finished run: the served model, and on a
 * run with a spend limit the `budget` block and the limit's verdict on
 * the run's own token counts. `stream` is the run's stream-json capture. */
export function withCursorRecord(result: RunResult, request: RunRequest, stream: string, stateRoot: string, monitor?: CursorSpendMonitor): RunResult {
  const chat = cursorChatId(stream);
  const record = chat === null ? null : readCursorChatRecord(cursorChatDirectory(stateRoot, chat));
  const served = servedOf(record);
  // The adapter sets `usage` on every result: a result line without a
  // `usage` field gives a block whose counts are all null, which is no
  // report (review a34). The chat record's counts stand in for it.
  const reported = result.usage != null && (result.usage.input_tokens !== null || result.usage.output_tokens !== null) ? result.usage : null;
  const read = monitor === undefined ? null
    : verdict(monitor, reported ?? (record !== null && record.requests.length > 0 ? cursorRecordedUsage(record.requests, monitor.promptBytes) : null), record, result.success);
  if (served === null && read === null) return result;
  let stdout = result.stdout;
  if (request.resultJson) {
    try {
      const output = JSON.parse(stdout);
      if (output?.codemux) {
        if (served !== null) output.codemux.served_model = served;
        if (read !== null) {
          output.codemux.budget = read.budget;
          if (read.failure !== null) output.codemux.failure_code = read.failure;
        }
        stdout = `${JSON.stringify(output)}\n`;
      }
    } catch { /* a failed run printed no envelope to extend */ }
  }
  const failed = read !== null && read.failure !== null;
  const next: RunResult = { ...result, stdout, ...(served === null ? {} : { servedModel: served }),
    ...(failed ? { success: false, exitCode: result.exitCode || 1, ...(read!.diagnostic === null ? {} : { stderr: appendDiagnostic(result.stderr, read!.diagnostic) }) } : {}) };
  return request.resultJson ? boundResultEnvelope("cursor", next, next.usage ?? emptyUsage(), next.servedModel ?? null) : next;
}
