/**
 * The spend limit and the token counts of an agy run on its own login,
 * read from agy's own record of each model request.
 *
 * agy has no spend limit, and the endpoint of its own login has no
 * documented setting, so no provider meter can sit in front of it. agy
 * does write one `gen_metadata` row per model request into the
 * conversation database while a print-mode run is in progress
 * (src/agy-experiment-evidence.ts; live on 2026-12-12, agy 1.5.29, Linux:
 * the first request's row was readable 1.6 s before the run of two
 * requests ended). The row carries `ModelUsageStats` and the provider's
 * `response_model`.
 *
 * The monitor reads that record every POLL_MS during the run, prices the
 * recorded requests at codemux's list prices (src/cost-estimate.ts), and
 * stops agy once the sum reaches the limit. The limit is checked between
 * model requests: the request that crosses it is already paid, and a
 * request agy sent before the next reading is in flight when agy stops.
 * A recorded model without a list price stops the run the same way,
 * because the limit cannot be kept over it.
 *
 * The same record supplies the run's token counts. In the record
 * `input_tokens` leaves out the cache reads (a second request recorded
 * 2163 input tokens beside 7981 cache reads), and the result frame's
 * `input_tokens` is the sum of the recorded ones (12193 for 10030 and
 * 2163). So when the frame's input and output equal the record's sums,
 * the normalized block reports the recorded input as uncached input and
 * the recorded cache reads beside it. Without a matching record the
 * counts are the frame's, read by the envelope parser under the same
 * rule (src/result-envelope/agy.ts): input as reported, cache reads
 * beside it, nothing subtracted.
 *
 * Recorded cache writes are a counter of their own. They are not part of
 * the record's `input_tokens`, so they stay out of the comparison with the
 * frame. The estimate has no price for them, so the normalized block and
 * the priced sum count them as input.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { AgyModelRequest } from "../agy-experiment-evidence.js";
import { agyAnswerTranscript } from "../agy-answer.js";
import { agyConversationId, agyConversationRequests } from "../agy-served-model.js";
import { answerBlockFields } from "../answer-complete.js";
import { estimateCallCost } from "../cost-estimate.js";
import type { StdoutSink } from "../process-runner.js";
import { appendDiagnostic, boundResultEnvelope, emptyUsage, safeTokenSum } from "../result-envelope/common.js";
import type { RunContext } from "../run-context.js";
import { errorText, UnreadableRecord } from "../spend-record-unreadable.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";

const POLL_MS = 250;
export type AgySpendStop = "budget-limit" | "budget-unpriced";

export interface AgyRecordedSpend {
  /** The token counts of every answered request, summed. */
  usage: ResultUsageBlock;
  /** The record's own input and output sums, as the result frame reports
   * them: `input` holds neither cache reads nor cache writes. */
  input: number;
  output: number;
  /** The recorded cache writes, which the usage block counts as input. */
  cacheWrite: number;
  /** Requests that recorded token counts. One without them got no answer. */
  requests: number;
  /** The list-price sum of the requests whose model has a price. */
  usd: number;
  /** The first recorded model without a list price, or null. */
  unpriced: string | null;
  /** The one model that answered every counted request, or null. */
  servedModel: string | null;
}

/** Prices a conversation's recorded requests. The counts are summed per
 * served model and each sum is priced once, so a run one model served
 * gets the figure the ledger computes from the same totals. */
export function agyRecordedSpend(requests: readonly AgyModelRequest[], requestedModel: string | undefined, ts: string): AgyRecordedSpend {
  type Sum = { input: number; output: number; cacheRead: number; cacheWrite: number };
  const byModel = new Map<string, Sum>();
  let count = 0;
  for (const request of requests) {
    if (request.usage === undefined) continue;
    count += 1;
    const sum = byModel.get(request.responseModel ?? "") ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    sum.input += request.usage.input;
    sum.cacheWrite += request.usage.cacheWrite;
    sum.output += request.usage.output;
    sum.cacheRead += request.usage.cacheRead;
    byModel.set(request.responseModel ?? "", sum);
  }
  // A cache write has no price of its own in the estimate: it is counted and priced as input.
  const block = (sum: Sum): ResultUsageBlock => ({
    input_tokens: sum.input + sum.cacheWrite, output_tokens: sum.output, cached_input_tokens: sum.cacheRead,
    total_tokens: safeTokenSum(sum.input + sum.cacheWrite, sum.cacheRead, sum.output), cost_usd: null,
  });
  let usd = 0, unpriced: string | null = null;
  const total: Sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const [model, sum] of byModel) {
    total.input += sum.input; total.output += sum.output; total.cacheRead += sum.cacheRead; total.cacheWrite += sum.cacheWrite;
    const cost = estimateCallCost({ ts, agent: "agy", model: requestedModel ?? null, model_effective: model === "" ? null : model,
      provider: "default", usage: block(sum), exit_code: 0 });
    if (cost === null) unpriced ??= model === "" ? requestedModel ?? "(agy's default model, not named in the record)" : model;
    else usd += cost;
  }
  const models = [...byModel.keys()];
  return { usage: count === 0 ? emptyUsage() : block(total), input: total.input, output: total.output, cacheWrite: total.cacheWrite, requests: count, usd, unpriced,
    servedModel: models.length === 1 && models[0] !== "" ? models[0]! : null };
}

/** The stdout sink of an own-login agy run with --max-budget-usd. It owns
 * stdin (a sink with `start` does): the one prompt frame, then the close
 * that ends agy's turn. */
export class AgySpendMonitor implements StdoutSink {
  /** Set once the monitor stopped the run. */
  stopped: AgySpendStop | null = null;
  conversation: string | null = null;
  readonly startedAt = new Date().toISOString();
  private capture = "";
  private bytes = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopRun: (() => void) | undefined;
  private lastStamp = "";
  private readonly record: UnreadableRecord;
  /** Why the last reading could not read the record, or null when it read it. */
  get unreadable(): string | null { return this.record.reason; }

  constructor(readonly limitUsd: number, private readonly model: string | undefined, private readonly stdinInput: string,
    readonly homes: ReadonlyArray<string | undefined>, private readonly pollMs = POLL_MS, graceMs?: number) {
    this.record = new UnreadableRecord(graceMs);
  }

  start(write: (line: string) => void, end: () => void, _abort: () => void, _cwd?: string, stop?: () => void): void {
    this.stopRun = stop;
    write(this.stdinInput);
    end();
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }
  push(chunk: string): void { this.capture += chunk; this.bytes += Buffer.byteLength(chunk); }
  finish(): string { this.halt(); return this.capture; }
  keptBytes(): number { return this.bytes; }
  closeProtocol(): void { this.halt(); }
  terminateProtocol(): void { this.halt(); }
  private halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** Size and time of the conversation's files: a reading is taken only when they changed. */
  private stamp(): string {
    const parts: string[] = [];
    for (const home of new Set(this.homes)) {
      if (home === undefined) continue;
      for (const suffix of [".db", ".db-wal"]) {
        const file = statSync(join(home, ".gemini", "antigravity-cli", "conversations", `${this.conversation}${suffix}`), { throwIfNoEntry: false });
        if (file) parts.push(`${home}${suffix}:${file.size}:${file.mtimeMs}`);
      }
    }
    return parts.join("|");
  }

  /** The record as it stands, priced; null while no home holds a readable one. */
  read(conversation: string | null = this.conversation): AgyRecordedSpend | null {
    for (const home of new Set(this.homes)) {
      const requests = agyConversationRequests(home, conversation);
      if (requests !== null) return agyRecordedSpend(requests, this.model, this.startedAt);
    }
    return null;
  }

  /** One reading. A failed one is read again on the next tick. A record
   * whose files exist and that stays unreadable for the grace time
   * (src/spend-record-unreadable.ts) stops agy: the limit cannot be kept
   * from a record codemux cannot read. */
  poll(): void {
    if (this.stopped !== null) return;
    let stop: AgySpendStop | null = null;
    try {
      this.conversation ??= agyConversationId(this.capture);
      if (this.conversation === null) return;
      const stamp = this.stamp();
      if (stamp === this.lastStamp && !this.record.pending) return;
      const spend = this.read();
      if (spend === null) {
        // No file yet: agy has recorded nothing. A file that is there and yields no reading is unreadable.
        if (stamp !== "" && this.record.note("agy's conversation record did not open")) stop = "budget-unpriced";
      } else {
        this.record.note(null);
        this.lastStamp = stamp;
        stop = agySpendVerdict(spend, this.limitUsd);
      }
    } catch (error) {
      if (this.record.note(errorText(error))) stop = "budget-unpriced";
    }
    if (stop === null) return;
    this.stopped = stop;
    this.halt();
    this.stopRun?.();
  }
}

export const AGY_SPEND_EXPERIMENT_REFUSAL =
  "agy keeps --max-budget-usd on its own login through its run's stdout sink, which an --experiment-mcp run uses for the experiment";

/** Gives an own-login run with --max-budget-usd its monitor. */
export function attachAgySpendMonitor(context: RunContext, request: RunRequest, stdinInput: string, homes: ReadonlyArray<string | undefined>): RunContext {
  if (request.maxBudgetUsd === undefined) return context;
  // validateRunRequest refused the pair before any state was written.
  if (context.stdoutSink !== undefined) throw new Error(AGY_SPEND_EXPERIMENT_REFUSAL);
  context.stdoutSink = context.agySpend = new AgySpendMonitor(request.maxBudgetUsd, request.model, stdinInput, homes);
  return context;
}

function agySpendVerdict(spend: AgyRecordedSpend, limitUsd: number): AgySpendStop | null {
  return spend.unpriced !== null ? "budget-unpriced" : spend.usd >= limitUsd ? "budget-limit" : null;
}

/** The result frame's own input and output counts, or null without a result frame. */
function resultFrameCounts(stream: string): { input: unknown; output: unknown } | null {
  for (const line of stream.split("\n").reverse()) {
    if (!line.includes('"result"')) continue;
    try {
      const frame = JSON.parse(line) as { event?: unknown; result?: { usage?: { input_tokens?: unknown; output_tokens?: unknown } } } | null;
      if (frame?.event === "result") return { input: frame.result?.usage?.input_tokens, output: frame.result?.usage?.output_tokens };
    } catch { /* not a frame */ }
  }
  return null;
}

interface Reading { spend: AgyRecordedSpend | null; usage: ResultUsageBlock | null; failure: AgySpendStop | null; diagnostic: string | null;
  budget: CodemuxResultBlock["budget"] | null }

function reading(result: RunResult, stream: string, homes: ReadonlyArray<string | undefined>, monitor: AgySpendMonitor | undefined, model: string | undefined): Reading {
  const conversation = agyConversationId(stream) ?? monitor?.conversation ?? null;
  let spend: AgyRecordedSpend | null = null;
  for (const home of new Set(homes)) {
    const requests = spend === null ? agyConversationRequests(home, conversation) : null;
    if (requests !== null) spend = agyRecordedSpend(requests, model, monitor?.startedAt ?? new Date().toISOString());
  }
  const counted = spend !== null && spend.requests > 0 ? spend : null;
  const frame = resultFrameCounts(stream);
  // The record replaces the counts only where it agrees with the run's own
  // report, or where the run was stopped before it reported any.
  const usage = counted === null ? null
    : frame === null ? (monitor?.stopped ? counted.usage : null)
    : frame.input === counted.input && frame.output === counted.output ? counted.usage : null;
  if (monitor === undefined) return { spend, usage, failure: null, diagnostic: null, budget: null };
  const limit = monitor.limitUsd;
  const verdict = counted === null ? null : agySpendVerdict(counted, limit);
  const failure = verdict ?? monitor.stopped ?? (counted === null && result.success ? "budget-unpriced" as const : null);
  const diagnostic = failure === null ? null
    : counted === null && monitor.stopped !== null && monitor.unreadable !== null
      ? `codemux: agy's conversation record could not be read (${monitor.unreadable}), so the spend limit was not kept; agy was stopped`
    : counted === null ? `codemux: agy's conversation record holds no model request codemux could read${monitor.stopped ? " after agy was stopped at its spend limit" : ", so the spend limit was not kept"}`
    : failure === "budget-unpriced" ? `codemux: agy recorded a request served by ${counted.unpriced ?? "a model"}, which has no list price, so the spend limit cannot be kept${monitor.stopped ? "; agy was stopped" : ""}`
    : `codemux: the run reached its spend limit of ${limit} USD (${counted.usd} USD at list prices over ${counted.requests} model request(s))` +
      (monitor.stopped ? "; agy was stopped" : "; the last request crossed it");
  return { spend, usage, failure, diagnostic,
    budget: { limit_usd: limit, spent_usd: counted?.usd ?? 0, cost_source: "price-table", requests: counted?.requests ?? 0 } };
}

/** The result of a run the monitor stopped. agy printed no result frame,
 * so the envelope is codemux's: an error status, the reason, and the
 * codemux block with the recorded counts. */
export function agyStoppedResult(result: RunResult, request: RunRequest, homes: ReadonlyArray<string | undefined>, monitor: AgySpendMonitor): RunResult {
  const stream = result.stdout;
  const read = reading(result, stream, homes, monitor, request.model);
  const usage = read.usage ?? emptyUsage(), servedModel = read.spend?.servedModel ?? null;
  const diagnostic = read.diagnostic ?? "codemux: agy was stopped at its spend limit";
  const codemux: CodemuxResultBlock = {
    agent: "agy", labels: request.labels ?? null, model_alias: request.modelAlias ?? null, model: request.model ?? null,
    served_model: servedModel, usage, session_id: null, recording: null, failure_code: read.failure ?? monitor.stopped,
    ...answerBlockFields(agyAnswerTranscript(stream)), ...(read.budget ? { budget: read.budget } : {}),
  };
  const stopped: RunResult = { ...result, success: false, exitCode: 1, usage, scanSurface: stream,
    ...(servedModel === null ? {} : { servedModel }), stderr: appendDiagnostic(result.stderr, diagnostic),
    stdout: request.resultJson ? `${JSON.stringify({ conversation_id: monitor.conversation, status: "ERROR", error: diagnostic, codemux })}\n` : "" };
  return request.resultJson ? boundResultEnvelope("agy", stopped, usage, servedModel) : stopped;
}

/** Applies the conversation record to a finished own-login run: the
 * recorded token counts where they agree with the run's report, and, on a
 * run with a spend limit, the `budget` block and the limit's verdict. */
export function withAgyRecordedSpend(result: RunResult, request: RunRequest, stream: string, homes: ReadonlyArray<string | undefined>, monitor?: AgySpendMonitor): RunResult {
  const read = reading(result, stream, homes, monitor, request.model);
  if (read.usage === null && read.budget === null) return result;
  const usage = read.usage ?? result.usage;
  let stdout = result.stdout;
  if (request.resultJson) {
    try {
      const output = JSON.parse(stdout);
      if (output?.codemux) {
        if (read.usage !== null) output.codemux.usage = read.usage;
        if (read.failure !== null) output.codemux.failure_code = read.failure;
        if (read.budget !== null) output.codemux.budget = read.budget;
        stdout = `${JSON.stringify(output)}\n`;
      }
    } catch { /* a failed run printed no envelope to extend */ }
  }
  const next: RunResult = { ...result, stdout, ...(usage === undefined ? {} : { usage }),
    ...(read.failure === null ? {} : { success: false, exitCode: result.exitCode || 1, stderr: appendDiagnostic(result.stderr, read.diagnostic!) }) };
  return request.resultJson ? boundResultEnvelope("agy", next, next.usage ?? emptyUsage(), next.servedModel ?? null) : next;
}
