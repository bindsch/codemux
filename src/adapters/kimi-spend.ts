/**
 * The served model and the spend limit of a Kimi run on Kimi's own login,
 * from Kimi's own record of the run.
 *
 * Kimi Code has no spend limit flag. On an OAuth login no provider meter
 * can stand in front of its requests: Kimi 2.10.0 names the stored
 * credential by a digest of the OAuth host and the base URL, so a changed
 * base URL finds no credential (live, 2026-12-24). Kimi does record every
 * model request while the run lives: each agent's `wire.jsonl` gains one
 * `usage.record` line per request (the alias of the model and the token
 * counts), and a `turn.ended` line whose `modelSteps` name the model id of
 * each request of the turn.
 *
 * With --max-budget-usd the watch below reads those logs every POLL_MS,
 * prices the requests recorded so far, and stops Kimi once the sum
 * reaches the limit. The limit is checked between model requests: the
 * request that crosses it is already made, and a request sent before the
 * next reading is in flight when Kimi stops. A run that finishes is judged
 * on its own session's record.
 *
 * The stream names the session only on its last line, so during the run
 * the watch counts every session directory that appeared under the Kimi
 * home after the launch began. Another Kimi process that starts a session
 * there meanwhile counts too, so the limit errs toward stopping early.
 *
 * Prices: the operator's stated price
 * (`CODEMUX_KIMI_PROVIDER_INPUT_USD_PER_MTOK` and
 * `..._OUTPUT_USD_PER_MTOK`), else codemux's price table for the model
 * the record names. Kimi Code's subscription models have no list price,
 * so a limit over them needs the stated price; without a price the flag
 * is refused before the launch. The figure is an estimate at that price,
 * not Kimi's bill.
 *
 * A request of a subagent is counted from that agent's own log. No
 * recorded sample holds a subagent log, so that part has fixture coverage
 * only.
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { answerBlockFields } from "../answer-complete.js";
import { estimateCost, priceFor, type ModelPrice } from "../complete/prices.js";
import { KIMI_ANSWER_FIELD } from "../result-envelope/kimi.js";
import { MAX_KIMI_WIRE_BYTES, readBoundedKimiFile } from "../kimi-wire-log.js";
import { KimiPlainFold } from "../plain-unwrap/kimi-fold.js";
import type { StdoutSink } from "../process-runner.js";
import { appendDiagnostic, emptyUsage, envelopePastCaptureBound, reportedCount, safeTokenSum } from "../result-envelope/common.js";
import type { RunContext } from "../run-context.js";
import { errorText, UnreadableRecord } from "../spend-record-unreadable.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { UsageRefusalError } from "../validation.js";

const POLL_MS = 250;
const MAX_ENTRIES = 10_000;
export type KimiSpendStop = "budget-limit" | "budget-unpriced";
export type KimiPrice = (model: string | null) => ModelPrice | null;
type PriceSource = "stated-price" | "price-table";

function children(path: string, limit = MAX_ENTRIES): string[] {
  try { return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, limit).map((entry) => entry.name); }
  catch { return []; }
}

/** The session directories under a Kimi home, `sessions/<workspace>/session_<id>`.
 * Without `before`, all of them. With it, those not in `before`, at most
 * `limit`: the bound counts the launch's own sessions. Applied to the
 * listing before the older ones are left out, it hid a new session in a
 * home with more sessions than the bound (review 29). */
export function kimiSessionDirectories(brandHome: string, before?: ReadonlySet<string>, limit = MAX_ENTRIES): string[] {
  const root = join(brandHome, "sessions"), found: string[] = [];
  for (const workspace of children(root, Infinity)) {
    for (const session of children(join(root, workspace), Infinity)) {
      if (!session.startsWith("session_")) continue;
      const directory = join(root, workspace, session);
      if (before?.has(directory) === true) continue;
      if (before !== undefined && found.length >= limit) return found;
      found.push(directory);
    }
  }
  return found;
}

const wireLogs = (session: string): Array<{ agent: string; path: string }> =>
  children(join(session, "agents")).map((agent) => ({ agent, path: join(session, "agents", agent, "wire.jsonl") }));

export interface KimiRecordedSpend {
  usage: ResultUsageBlock;
  /** Model requests the logs record. */
  requests: number;
  usd: number;
  /** What kept a request from being priced: a model without a price, or a record without a token count. */
  unpriced: string | null;
  /** The model ids the `turn.ended` records name, in first-seen order. */
  models: string[];
  /** Why a wire log that exists could not be read (past its size bound, a
   * link, invalid UTF-8). Its requests are in none of the counts, so a
   * limit over this reading is not kept. */
  unreadable: string | null;
}

/** The recorded requests of these sessions, priced. A line Kimi has not
 * finished writing is not valid JSON and is left for the next reading. An
 * agent directory without a log yet holds no request; a log that exists
 * and cannot be read is reported in `unreadable`. */
export function kimiRecordedSpend(sessions: readonly string[], price: KimiPrice): KimiRecordedSpend {
  let input = 0, output = 0, cached = 0, requests = 0, usd = 0, unpriced: string | null = null, unreadable: string | null = null;
  const models: string[] = [];
  for (const session of sessions) {
    for (const { agent, path } of wireLogs(session)) {
      let text: string;
      try { text = readBoundedKimiFile(path, MAX_KIMI_WIRE_BYTES); }
      catch (error) {
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) unreadable ??= errorText(error);
        continue;
      }
      for (const line of text.split(/\r?\n/)) {
        const usageLine = line.includes('"usage.record"');
        if (!usageLine && !line.includes('"turn.ended"')) continue;
        let record: { type?: unknown; agentId?: unknown; model?: unknown; usage?: Record<string, unknown> | null; modelSteps?: unknown } | null;
        try { record = JSON.parse(line); } catch { continue; }
        if (record === null || typeof record !== "object") continue;
        if (record.type === "turn.ended" && Array.isArray(record.modelSteps)) {
          for (const step of record.modelSteps as Array<{ model?: unknown } | null>) {
            if (typeof step?.model === "string" && step.model !== "" && !models.includes(step.model)) models.push(step.model);
          }
        }
        if (record.type !== "usage.record" || (record.agentId !== undefined && record.agentId !== agent)) continue;
        requests++;
        const counts = record.usage !== null && typeof record.usage === "object" ? record.usage : {};
        // Kimi leaves a cache count out of a record that used no cache (src/kimi-wire-log.ts).
        const count = (key: string, optional: boolean): number | null => optional && counts[key] === undefined ? 0 : reportedCount(counts[key]);
        const fresh = count("inputOther", false), out = count("output", false), read = count("inputCacheRead", true), write = count("inputCacheCreation", true);
        const alias = typeof record.model === "string" && record.model !== "" ? record.model : null;
        if (fresh === null || out === null || read === null || write === null) { unpriced ??= "a request whose record lacks a token count"; continue; }
        input += fresh; output += out; cached += read + write;
        const rate = price(alias);
        if (rate === null) unpriced ??= alias ?? "a model the record does not name";
        else usd += estimateCost({ input: fresh, cacheRead: read, cacheWrite: write, output: out }, rate);
      }
    }
  }
  const usage: ResultUsageBlock = requests === 0 ? emptyUsage()
    : { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_tokens: safeTokenSum(input, output, cached), cost_usd: null };
  return { usage, requests, usd: Number(usd.toFixed(6)), unpriced, models, unreadable };
}

/** The price a Kimi record is counted at: the operator's stated price, else the table's for the model. */
export function kimiRecordPrice(stated: ModelPrice | null): { price: KimiPrice; source: PriceSource } {
  return { price: (model) => stated ?? (model === null ? null : priceFor(model, null)), source: stated === null ? "price-table" : "stated-price" };
}

/** Whether this own-login run keeps a spend limit from Kimi's records. It
 * refuses, before any state is written, a limit the watch cannot keep: on
 * a run whose stdout sink is taken (--experiment-mcp, or a prompt past the
 * argv bound, which runs over Kimi's ACP server), and without a price (no
 * stated price, and no requested model with a list price). */
export function assertKimiRecordBudget(request: RunRequest, stated: ModelPrice | null, acp: boolean): boolean {
  if (request.maxBudgetUsd === undefined) return false;
  if (request.experimentMcp !== undefined) {
    throw new UsageRefusalError("kimi keeps --max-budget-usd on its own login through its run's stdout sink, which an --experiment-mcp run uses for the experiment");
  }
  if (acp) {
    throw new UsageRefusalError("kimi keeps --max-budget-usd on its own login through its run's stdout sink, which a prompt past the argv bound uses: it runs over Kimi's ACP server");
  }
  if (stated !== null || (request.model !== undefined && priceFor(request.model, null) !== null)) return true;
  throw new UsageRefusalError(
    "kimi keeps --max-budget-usd on its own login from Kimi's token records, which need a price: set " +
    "CODEMUX_KIMI_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_KIMI_PROVIDER_OUTPUT_USD_PER_MTOK, or name a model in codemux's price table");
}

/** Keeps the limit of one run: the sessions that appear after it was built are the run's. */
export class KimiSpendWatch {
  /** Set once the watch stopped the run. */
  stopped: KimiSpendStop | null = null;
  private readonly before: Set<string>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastStamp = "";
  private readonly record: UnreadableRecord;
  /** Why the last reading could not read a log, or null when it read them all. */
  get unreadable(): string | null { return this.record.reason; }

  constructor(readonly limitUsd: number, readonly brandHome: string, readonly price: KimiPrice, readonly source: PriceSource,
    private readonly pollMs = POLL_MS, graceMs?: number) {
    this.before = new Set(kimiSessionDirectories(brandHome));
    this.record = new UnreadableRecord(graceMs);
  }

  begin(stop: (() => void) | undefined): void {
    this.timer = setInterval(() => this.poll(stop), this.pollMs);
    this.timer.unref?.();
  }
  halt(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

  /** The sessions that appeared after the launch began. */
  sessions(): string[] { return kimiSessionDirectories(this.brandHome, this.before); }

  /** One reading, taken only when a log's size changed. A log that cannot
   * be read is read again on the next tick, whatever its size: a file Kimi
   * is writing can be unreadable for a moment. A log that stays unreadable
   * for the grace time (src/spend-record-unreadable.ts) stops Kimi: the
   * limit cannot be kept from a record codemux cannot read. Skipping such
   * a log left a run past the log's size bound unwatched (review 30). */
  poll(stop?: () => void): void {
    if (this.stopped !== null) return;
    let verdict: KimiSpendStop | null = null;
    try {
      const sessions = this.sessions();
      const stamp = sessions.flatMap(wireLogs).map(({ path }) => `${path}:${statSync(path, { throwIfNoEntry: false })?.size ?? ""}`).join("|");
      if (stamp === this.lastStamp && !this.record.pending) return;
      const spend = kimiRecordedSpend(sessions, this.price);
      this.lastStamp = stamp;
      const lasting = this.record.note(spend.unreadable);
      verdict = spendVerdict({ ...spend, unreadable: lasting ? spend.unreadable : null }, this.limitUsd);
    } catch (error) {
      if (this.record.note(errorText(error))) verdict = "budget-unpriced";
    }
    if (verdict === null) return;
    this.stopped = verdict;
    this.halt();
    stop?.();
  }
}

/** The limit's verdict on a reading. A log that could not be read may hold
 * any number of requests, so the limit is not kept, whatever the rest shows. */
function spendVerdict(spend: KimiRecordedSpend, limitUsd: number): KimiSpendStop | null {
  if (spend.unreadable !== null) return "budget-unpriced";
  return spend.requests === 0 ? null : spend.unpriced !== null ? "budget-unpriced" : spend.usd >= limitUsd ? "budget-limit" : null;
}

/** A plain run's sink: the plain fold, with the watch started beside it. Kimi reads no stdin, so it is closed at once. */
export class KimiSpendFold extends KimiPlainFold {
  constructor(readonly watch: KimiSpendWatch) { super(); }
  start(_write: (line: string) => void, end: () => void, _abort: () => void, _cwd?: string, stop?: () => void): void { end(); this.watch.begin(stop); }
  override finish(): string { this.watch.halt(); return super.finish(); }
  terminateProtocol(): void { this.watch.halt(); }
}

/** A --result-json run's sink: the whole stream, as a run without a sink captures it. */
export class KimiSpendCapture implements StdoutSink {
  private capture = "";
  private bytes = 0;
  constructor(readonly watch: KimiSpendWatch) {}
  start(_write: (line: string) => void, end: () => void, _abort: () => void, _cwd?: string, stop?: () => void): void { end(); this.watch.begin(stop); }
  push(chunk: string): void { this.capture += chunk; this.bytes += Buffer.byteLength(chunk); }
  finish(): string { this.watch.halt(); return this.capture; }
  keptBytes(): number { return this.bytes; }
  terminateProtocol(): void { this.watch.halt(); }
}

/** Gives an own-login run with --max-budget-usd its watch and the sink that starts it. */
export function attachKimiSpendWatch(context: RunContext, request: RunRequest, brandHome: string, stated: ModelPrice | null): RunContext {
  if (request.maxBudgetUsd === undefined) return context;
  const { price, source } = kimiRecordPrice(stated);
  const watch = context.kimiSpend = new KimiSpendWatch(request.maxBudgetUsd, brandHome, price, source);
  context.stdoutSink = request.resultJson ? new KimiSpendCapture(watch) : new KimiSpendFold(watch);
  return context;
}

interface Reading { spend: KimiRecordedSpend; served: string | null; failure: KimiSpendStop | null; diagnostic: string | null; budget: CodemuxResultBlock["budget"] | null }

function reading(result: RunResult, sessions: readonly string[], watch: KimiSpendWatch | undefined): Reading {
  const spend = kimiRecordedSpend(sessions, watch?.price ?? (() => null));
  const served = spend.models.length === 1 ? spend.models[0]! : null;
  if (watch === undefined) return { spend, served, failure: null, diagnostic: null, budget: null };
  const limit = watch.limitUsd;
  // A run that answered while its record holds no request spent where the record does not show, so its limit was not kept.
  const failure = spendVerdict(spend, limit) ?? watch.stopped ?? (spend.requests === 0 && result.success ? "budget-unpriced" as const : null);
  // A watch that stopped on a log it could not read names that reason when the last reading read it.
  const unreadable = spend.unreadable ?? (watch.stopped === "budget-unpriced" && spend.unpriced === null ? watch.unreadable : null);
  const diagnostic = failure === null ? null
    : unreadable !== null ? `codemux: Kimi's session record could not be read (${unreadable}), so the spend limit was not kept${watch.stopped ? "; kimi was stopped" : ""}`
    : spend.requests === 0 ? `codemux: Kimi's session record holds no model request codemux could read${watch.stopped ? " after kimi was stopped at its spend limit" : ", so the spend limit was not kept"}`
    : failure === "budget-unpriced" ? `codemux: Kimi recorded ${spend.unpriced ?? "a request"}, which codemux cannot price, so the spend limit cannot be kept${watch.stopped ? "; kimi was stopped" : ""}`
    : `codemux: the run reached its spend limit of ${limit} USD (${spend.usd} USD ${watch.source === "stated-price" ? "at the stated price" : "at list prices"} over ${spend.requests} model request(s))` +
      (watch.stopped ? "; kimi was stopped" : "; the last request crossed it");
  return { spend, served, failure, diagnostic, budget: { limit_usd: limit, spent_usd: spend.usd, cost_source: watch.source, requests: spend.requests } };
}

/** The result of a run the watch stopped. Kimi printed no closing line, so
 * the envelope is codemux's: the reason, and the codemux block with the
 * recorded counts. */
export function kimiStoppedResult(result: RunResult, request: RunRequest, watch: KimiSpendWatch): RunResult {
  const sessions = watch.sessions();
  const read = reading(result, sessions, watch);
  const usage = read.spend.usage, diagnostic = read.diagnostic ?? "codemux: kimi was stopped at its spend limit";
  const sessionId = sessions.length === 1 ? basename(sessions[0]!) : null;
  const codemux: CodemuxResultBlock = {
    agent: "kimi", labels: request.labels ?? null, model_alias: request.modelAlias ?? null, model: request.model ?? null,
    served_model: read.served, usage, session_id: sessionId, recording: null, failure_code: read.failure ?? watch.stopped,
    ...answerBlockFields(null), ...(read.budget ? { budget: read.budget } : {}),
  };
  return { ...result, success: false, exitCode: 1, usage, scanSurface: `${result.stdout}\n${result.stderr}`,
    ...(read.served === null ? {} : { servedModel: read.served }), stderr: appendDiagnostic(result.stderr, diagnostic),
    stdout: request.resultJson ? `${JSON.stringify({ [KIMI_ANSWER_FIELD]: "", events: [], session_id: sessionId, error: diagnostic, codemux })}\n` : "" };
}

/** Applies Kimi's record to a processed own-login run: the served model
 * where one model id served every request, and on a run with a spend limit
 * the `budget` block and the limit's verdict. `wireLog` is the run's main
 * wire log when its stream named the session. */
export function withKimiRecord(result: RunResult, request: RunRequest, wireLog: string | undefined, watch?: KimiSpendWatch): RunResult {
  const sessions = wireLog !== undefined ? [dirname(dirname(dirname(wireLog)))] : watch?.sessions() ?? [];
  if (sessions.length === 0 && watch === undefined) return result;
  const read = reading(result, sessions, watch);
  const served = result.servedModel ?? read.served;
  if (served === null && read.budget === null) return result;
  let stdout = result.stdout;
  if (request.resultJson) {
    try {
      const output = JSON.parse(stdout);
      if (output?.codemux) {
        if (served !== null) output.codemux.served_model ??= served;
        if (read.budget !== null) {
          output.codemux.budget = read.budget;
          if (read.failure !== null) output.codemux.failure_code = read.failure;
        }
        const serialized = `${JSON.stringify(output)}\n`;
        if (!envelopePastCaptureBound(serialized)) stdout = serialized;
      }
    } catch { /* a failed run printed no envelope to extend */ }
  }
  return { ...result, stdout, ...(served === null ? {} : { servedModel: served }),
    ...(read.failure === null ? {} : { success: false, exitCode: result.exitCode || 1, stderr: appendDiagnostic(result.stderr, read.diagnostic!) }) };
}

/** processRunResult of an own-login Kimi run: the stopped run's result, else the adapter's own with the record applied. */
export function kimiRecordResult(result: RunResult, request: RunRequest, context: RunContext | undefined, ownLogin: () => boolean, process: () => RunResult): RunResult {
  if (context?.kimiSpend?.stopped) return kimiStoppedResult(result, request, context.kimiSpend);
  const processed = process();
  let own = false;
  try { own = ownLogin(); } catch { /* an invalid override: the launch refused it, and its result is not an own-login one */ }
  if (!own || request.experimentMcp !== undefined) return processed;
  try { return withKimiRecord(processed, request, context?.kimiWireLogPath, context?.kimiSpend); }
  catch (error) {
    if (context?.kimiSpend === undefined) return processed;
    // A limit whose record cannot be read was not kept: the run fails and says so.
    return { ...processed, success: false, exitCode: processed.exitCode || 1,
      stderr: appendDiagnostic(processed.stderr, `codemux: Kimi's session record could not be read, so the spend limit was not kept: ${error instanceof Error ? error.message : String(error)}`) };
  }
}
