/**
 * A spend limit kept from the usage a harness prints on its own output
 * stream, for a harness whose own login has no endpoint codemux can put a
 * provider meter in front of.
 *
 * The harness's adapter gives the run a `StreamSpendSink`. The sink reads
 * the stream line by line beside the run's own sink, and a parser of the
 * harness's wire (src/adapters/qwen-spend.ts; src/adapters/gemini-spend.ts
 * and src/adapters/droid-spend.ts read a record of the harness beside the
 * stream, through `RecordSpendSink`) tells the watch each model
 * request the stream reports. The watch prices the request and stops the
 * harness once the sum reaches the limit. The limit is checked after each
 * reported request: the request that crosses it is already made.
 *
 * Prices: the operator's stated price
 * (`CODEMUX_<AGENT>_PROVIDER_INPUT_USD_PER_MTOK` and
 * `..._OUTPUT_USD_PER_MTOK`), else codemux's price table for the model the
 * stream names. The figure is an estimate at that price, not the
 * provider's bill.
 *
 * The limit fails closed (`budget-unpriced`): on a request the parser
 * cannot read or price, and on a run that answered while the stream
 * reported no request.
 */
import { answerBlockFields } from "./answer-complete.js";
import { estimateCost, priceFor, type ModelPrice } from "./complete/prices.js";
import type { StdoutSink } from "./process-runner.js";
import { appendDiagnostic, emptyUsage, envelopePastCaptureBound, safeTokenSum } from "./result-envelope/common.js";
import type { AgentId, CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "./types.js";
import { UsageRefusalError } from "./validation.js";

export type StreamSpendStop = "budget-limit" | "budget-unpriced";
type PriceSource = "stated-price" | "price-table";

/** One model request as the stream reports it. `input` is the whole prompt, the cached part included. */
export interface StreamSpendRequest { model: string | null; input: number; output: number; cacheRead: number; cacheWrite: number }

/** Refuses, before any state is written, a limit the watch cannot keep. `events` names the harness's usage events in the refusal. */
export function assertStreamSpendBudget(agent: AgentId, events: string, request: RunRequest, stated: ModelPrice | null): void {
  if (request.experimentMcp !== undefined) {
    throw new UsageRefusalError(`${agent} keeps --max-budget-usd on its own login from ${events}, read by the run's output sink, which an --experiment-mcp run does not use`);
  }
  if (stated !== null || (request.model !== undefined && priceFor(request.model, null) !== null)) return;
  const name = agent.toUpperCase();
  throw new UsageRefusalError(
    `${agent} keeps --max-budget-usd on its own login from ${events}, which need a price: set ` +
    `CODEMUX_${name}_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_${name}_PROVIDER_OUTPUT_USD_PER_MTOK, or name a model in codemux's price table`);
}

/** Keeps the limit of one run. */
export class StreamSpendWatch {
  /** Set once the watch stopped the run. */
  stopped: StreamSpendStop | null = null;
  /** Model requests the stream reported with token counts. */
  requests = 0;
  /** Set by a parser once the harness reported the end of its run: the verdict is then the result's, and nothing is left to stop. */
  ended = false;
  /** What kept a request from being priced. */
  unpriced: string | null = null;
  /** The model ids the counted requests name. */
  readonly models = new Set<string>();
  private micro = 0;
  private input = 0;
  private output = 0;
  private cached = 0;
  readonly source: PriceSource;

  /** `label` is the harness's name in a diagnostic ("Qwen Code"). */
  constructor(readonly agent: AgentId, readonly label: string, readonly limitUsd: number, private readonly stated: ModelPrice | null) {
    this.source = stated === null ? "price-table" : "stated-price";
  }

  get usd(): number { return Number(this.micro.toFixed(6)); }

  get usage(): ResultUsageBlock {
    return this.requests === 0 || this.unpriced !== null ? emptyUsage()
      : { input_tokens: this.input, output_tokens: this.output, cached_input_tokens: this.cached, total_tokens: safeTokenSum(this.input, this.output, this.cached), cost_usd: null };
  }

  /** Counts one reported request at its price. With `listed` false the
   * tokens are a sum the harness reports beside its listed requests: they
   * are priced, and `requests` does not count them. */
  count(request: StreamSpendRequest, listed = true): void {
    if (listed) this.requests++;
    const cache = safeTokenSum(request.cacheRead, request.cacheWrite);
    if (cache === null || cache > request.input) { this.fail("a request with inconsistent token counts"); return; }
    const rate = this.stated ?? (request.model === null ? null : priceFor(request.model, null));
    if (rate === null) { this.fail(request.model === null ? "a request that names no model" : `the model ${request.model}`); return; }
    if (request.model !== null) this.models.add(request.model);
    this.input += request.input - cache; this.output += request.output; this.cached += cache;
    this.micro += estimateCost({ input: request.input - cache, cacheRead: request.cacheRead, cacheWrite: request.cacheWrite, output: request.output }, rate);
  }

  /** Records what the stream reported that cannot be priced. The first reason is kept. */
  fail(reason: string): void { this.unpriced ??= reason; }

  /** The limit's verdict on what the stream shows so far. */
  verdict(): StreamSpendStop | null {
    return this.unpriced !== null ? "budget-unpriced" : this.requests > 0 && this.usd >= this.limitUsd ? "budget-limit" : null;
  }

  /** Stops the run once, when the verdict asks for it. */
  settle(stop?: () => void): void {
    if (this.stopped !== null || this.ended) return;
    const verdict = this.verdict();
    if (verdict === null) return;
    this.stopped = verdict;
    stop?.();
  }

  /** The verdict on a run that ended by itself: the last request may have
   * crossed the limit, and an answer without a counted request was spent
   * where the stream does not show. */
  final(answered: boolean): StreamSpendStop | null {
    return this.stopped ?? this.verdict() ?? (answered && this.requests === 0 ? "budget-unpriced" : null);
  }

  budget(): NonNullable<CodemuxResultBlock["budget"]> {
    return { limit_usd: this.limitUsd, spent_usd: this.usd, cost_source: this.source, requests: this.requests };
  }

  diagnostic(failure: StreamSpendStop): string {
    const stopped = this.stopped !== null ? `; ${this.agent} was stopped` : "";
    if (failure === "budget-limit") {
      return `codemux: the run reached its spend limit of ${this.limitUsd} USD (${this.usd} USD ${this.source === "stated-price" ? "at the stated price" : "at list prices"} ` +
        `over ${this.requests} model request(s))${stopped === "" ? "; the last request crossed it" : stopped}`;
    }
    if (this.unpriced !== null) return `codemux: ${this.label} reported ${this.unpriced}, which codemux cannot price, so the spend limit cannot be kept${stopped}`;
    return `codemux: ${this.label}'s output reported no model request with token counts, so the spend limit was not kept`;
  }
}

/** Reads one harness's wire for the watch. */
export interface StreamSpendParser {
  /** Whether a line that starts with `head` is read whole; any other line is given by its first bytes only. */
  wanted(head: string): boolean;
  /** One line of the stream. `whole` is false for a line cut at the bound. */
  line(text: string, whole: boolean): void;
}

const HEAD_CHARS = 512;
const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** The run's sink with the watch beside it: every chunk goes to the run's
 * own sink unchanged, and each complete line goes to the parser. With
 * `prompt` set the sink delivers the prompt on stdin itself, as the runner
 * does for a sink without a protocol. */
export class StreamSpendSink implements StdoutSink {
  private current = "";
  private whole = true;
  private stop: (() => void) | undefined;

  constructor(private readonly inner: StdoutSink, private readonly prompt: string | null, readonly watch: StreamSpendWatch, private readonly parser: StreamSpendParser) {}

  start(write: (line: string) => void, end: () => void, _abort: () => void, _cwd?: string, stop?: () => void): void {
    this.stop = stop;
    if (this.prompt !== null) write(this.prompt);
    end();
  }

  push(chunk: string): void {
    this.inner.push(chunk);
    let rest = chunk;
    while (rest.length > 0) {
      const newline = rest.indexOf("\n");
      const piece = newline === -1 ? rest : rest.slice(0, newline);
      rest = newline === -1 ? "" : rest.slice(newline + 1);
      if (this.whole) {
        const bound = this.parser.wanted((this.current + piece).slice(0, 64)) ? MAX_LINE_CHARS : HEAD_CHARS;
        if (this.current.length + piece.length > bound) { this.current += piece.slice(0, bound - this.current.length); this.whole = false; }
        else this.current += piece;
      }
      if (newline !== -1) this.endLine();
    }
  }

  private endLine(): void {
    const text = this.current, whole = this.whole;
    this.current = ""; this.whole = true;
    if (text.trim() === "" || this.watch.stopped !== null) return;
    this.parser.line(text, whole);
    this.watch.settle(this.stop);
  }

  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    if (this.current !== "") this.endLine();
    return this.inner.finish(options);
  }

  keptBytes(): number { return this.inner.keptBytes(); }

  /** The marker evidence of the run's own sink (src/stream-marker-scan.ts). */
  droppedMarkerEvidence(): string {
    const inner = this.inner as { droppedMarkerEvidence?: () => string };
    return typeof inner.droppedMarkerEvidence === "function" ? inner.droppedMarkerEvidence() : "";
  }
}

/** A parser that also reads a record the harness writes beside its stream. `last` marks the reading after which nothing more is read. */
export interface SpendRecordReader extends StreamSpendParser { read(last?: boolean): void }

const RECORD_POLL_MS = 250;

/** The run's sink with a record read beside the stream, every
 * RECORD_POLL_MS: the reading starts with the run and ends with it. A
 * reading that throws fails the limit. */
export class RecordSpendSink extends StreamSpendSink {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(inner: StdoutSink, prompt: string | null, watch: StreamSpendWatch, private readonly reader: SpendRecordReader, private readonly pollMs = RECORD_POLL_MS) {
    super(inner, prompt, watch, reader);
  }

  override start(write: (line: string) => void, end: () => void, abort: () => void, cwd?: string, stop?: () => void): void {
    super.start(write, end, abort, cwd, stop);
    this.timer = setInterval(() => this.poll(stop), this.pollMs);
    this.timer.unref?.();
  }

  private readRecord(last: boolean): void {
    try { this.reader.read(last); } catch (error) { this.watch.fail(`a record codemux could not read (${error instanceof Error ? error.message : String(error)})`); }
  }

  /** One reading between two lines of the stream. */
  poll(stop?: () => void): void {
    if (this.watch.stopped === null) { this.readRecord(false); this.watch.settle(stop); }
    if (this.watch.stopped !== null) this.halt();
  }

  halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** The last reading: a run that ended without its closing event is judged on its record. */
  override finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    this.halt();
    const output = super.finish(options);
    if (this.watch.stopped === null) this.readRecord(true);
    return output;
  }

  terminateProtocol(): void { this.halt(); }
}

/** The result of a run the watch stopped. The harness printed no closing
 * line, so the envelope is codemux's: the codemux block with the counted
 * usage and the reason. `answerField` is the harness's native answer field. */
export function streamSpendStoppedResult(result: RunResult, request: RunRequest, watch: StreamSpendWatch, answerField: string): RunResult {
  const failure = watch.stopped ?? "budget-unpriced", usage = watch.usage, diagnostic = watch.diagnostic(failure);
  const codemux: CodemuxResultBlock = {
    agent: watch.agent, labels: request.labels ?? null, model_alias: request.modelAlias ?? null, model: request.model ?? null,
    served_model: null, usage, session_id: null, recording: null, failure_code: failure,
    ...answerBlockFields(null), budget: watch.budget(),
  };
  return { ...result, success: false, exitCode: 1, usage, scanSurface: `${result.stdout}\n${result.stderr}`,
    stderr: appendDiagnostic(result.stderr, diagnostic),
    stdout: request.resultJson ? `${JSON.stringify({ [answerField]: "", usage, error: diagnostic, codemux })}\n` : "" };
}

/** Applies the watch to a run that ended by itself: the `budget` block, and the limit's verdict. */
export function withStreamSpend(result: RunResult, request: RunRequest, watch: StreamSpendWatch): RunResult {
  const failure = watch.final(result.success);
  let stdout = result.stdout;
  if (request.resultJson) {
    try {
      const output = JSON.parse(stdout);
      if (output?.codemux) {
        output.codemux.budget = watch.budget();
        if (failure !== null) output.codemux.failure_code = failure;
        const serialized = `${JSON.stringify(output)}\n`;
        if (!envelopePastCaptureBound(serialized)) stdout = serialized;
      }
    } catch { /* a failed run printed no envelope to extend */ }
  }
  return failure === null ? { ...result, stdout }
    : { ...result, stdout, success: false, exitCode: result.exitCode || 1, stderr: appendDiagnostic(result.stderr, watch.diagnostic(failure)) };
}

/** processRunResult of a run with a watch: the stopped run's result, else the adapter's own with the watch applied. */
export function streamSpendResult(result: RunResult, request: RunRequest, watch: StreamSpendWatch, answerField: string, process: () => RunResult): RunResult {
  return watch.stopped !== null ? streamSpendStoppedResult(result, request, watch, answerField) : withStreamSpend(process(), request, watch);
}
