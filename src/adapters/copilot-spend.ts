/**
 * The spend limit of a Copilot run on Copilot's own GitHub login, from
 * Copilot's own usage events.
 *
 * Copilot CLI has no spend limit flag. On a GitHub login codemux knows no
 * endpoint to put a provider meter in front of: the Copilot API host comes
 * with the account's user record, which codemux does not read. Copilot does
 * report every model request while the run lives: the observed run
 * (src/copilot-model-run.ts) receives one `assistant.usage` event per
 * request, of the main agent and of each subagent, with the model id and
 * the token counts (`inputTokens`, which includes the cached input,
 * `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`).
 *
 * With --max-budget-usd the watch below prices each event as it arrives
 * and stops Copilot once the sum reaches the limit. The limit is checked
 * after each model request: the request that crosses it is already made.
 * Codemux sends the model requests of an observed run itself, and it sends
 * none after the watch stopped. A plain run under a limit is the observed
 * run too, because Copilot's plain JSONL writer leaves the usage events out.
 *
 * Prices: the operator's stated price
 * (`CODEMUX_COPILOT_PROVIDER_INPUT_USD_PER_MTOK` and
 * `..._OUTPUT_USD_PER_MTOK`), else codemux's price table for the model the
 * event names. The figure is an estimate at that price, not GitHub's bill.
 *
 * `copilotUsage.totalNanoAiu` in the same event is Copilot's own charge
 * for the request, in billionths of an "AI unit" (the CLI's footer shows
 * it as AI credits). The CLI bundle states no dollar value for one unit,
 * and a plan's included allowance makes that value depend on the account,
 * so the limit does not use it. The event's `cost` is a premium-request
 * multiplier, never USD.
 *
 * The limit fails closed (`budget-unpriced`): on an event without the
 * token counts or with every count zero (what Copilot reports when the
 * answer carried no usage), on a model without a price, and on a run that ends with
 * more assistant messages than usage events, since each message is the
 * result of one model request.
 */
import { answerBlockFields } from "../answer-complete.js";
import { estimateCost, priceFor, type ModelPrice } from "../complete/prices.js";
import { COPILOT_ANSWER_FIELD } from "../result-envelope/copilot.js";
import { appendDiagnostic, emptyUsage, envelopePastCaptureBound, reportedTokenCount, safeTokenSum } from "../result-envelope/common.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { refusedAsUnproven, unprovenNotice } from "../unproven-carriers.js";
import { UsageRefusalError } from "../validation.js";

export const COPILOT_RECORD_BUDGET_CELL = "run.max-budget-usd.own-login" as const;
export type CopilotSpendStop = "budget-limit" | "budget-unpriced";
type PriceSource = "stated-price" | "price-table";

/** Whether the own-login limit may be tried: the carrier has no live run on a GitHub login yet (src/unproven-carriers.ts). */
export function copilotRecordBudgetTried(): boolean {
  return !refusedAsUnproven(COPILOT_RECORD_BUDGET_CELL, "copilot");
}

/** Refuses, before any state is written, a limit the watch cannot keep. */
export function assertCopilotRecordBudget(request: RunRequest, stated: ModelPrice | null, networkRestricted: boolean): void {
  if (request.experimentMcp !== undefined) {
    throw new UsageRefusalError("copilot keeps --max-budget-usd on its own login from the usage events of its observed run, which an --experiment-mcp run does not use");
  }
  if (networkRestricted) {
    throw new UsageRefusalError(
      "copilot keeps --max-budget-usd on its own login from the usage events of its observed run, which needs a loopback endpoint, " +
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted");
  }
  if (stated !== null || (request.model !== undefined && priceFor(request.model, null) !== null)) return;
  throw new UsageRefusalError(
    "copilot keeps --max-budget-usd on its own login from Copilot's usage events, which need a price: set " +
    "CODEMUX_COPILOT_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_COPILOT_PROVIDER_OUTPUT_USD_PER_MTOK, or name a model in codemux's price table");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Keeps the limit of one observed run. `note` takes every event of the run. */
export class CopilotSpendWatch {
  /** Set once the watch stopped the run. */
  stopped: CopilotSpendStop | null = null;
  /** Model requests the usage events report. */
  requests = 0;
  /** Assistant messages of the run, the main agent's and the subagents'. */
  messages = 0;
  /** What kept a request from being priced. */
  unpriced: string | null = null;
  private micro = 0;
  private input = 0;
  private output = 0;
  private cached = 0;
  readonly source: PriceSource;

  constructor(readonly limitUsd: number, private readonly stated: ModelPrice | null) {
    this.source = stated === null ? "price-table" : "stated-price";
  }

  get usd(): number { return Number(this.micro.toFixed(6)); }

  get usage(): ResultUsageBlock {
    return this.requests === 0 || this.unpriced !== null ? emptyUsage()
      : { input_tokens: this.input, output_tokens: this.output, cached_input_tokens: this.cached, total_tokens: safeTokenSum(this.input, this.output, this.cached), cost_usd: null };
  }

  /** The limit's verdict on what the events show so far. */
  verdict(): CopilotSpendStop | null {
    return this.unpriced !== null ? "budget-unpriced" : this.requests > 0 && this.usd >= this.limitUsd ? "budget-limit" : null;
  }

  /** Counts one event. Calls `stop` once, when this event makes the watch stop the run. */
  note(event: Record<string, unknown>, stop?: () => void): void {
    if (this.stopped !== null) return;
    if (event.type === "assistant.message") { this.messages++; return; }
    if (event.type !== "assistant.usage") return;
    this.requests++;
    const data = record(event.data);
    const incoming = reportedTokenCount(data?.inputTokens), out = reportedTokenCount(data?.outputTokens);
    const read = reportedTokenCount(data?.cacheReadTokens), write = reportedTokenCount(data?.cacheWriteTokens);
    const cache = read === null || write === null ? null : safeTokenSum(read, write);
    const model = typeof data?.model === "string" && data.model.trim() !== "" ? data.model : null;
    if (incoming === null || out === null || read === null || write === null || cache === null || cache > incoming) {
      this.unpriced ??= "a request whose usage event lacks consistent token counts";
    } else if (incoming === 0 && out === 0) {
      // Copilot 1.0.85 reports zero for every count when the provider's answer carried no usage (stand-in run, 2026-12-24).
      this.unpriced ??= "a request whose usage event counts no token";
    } else {
      const rate = this.stated ?? (model === null ? null : priceFor(model, null));
      if (rate === null) this.unpriced ??= model ?? "a model the usage event does not name";
      else {
        this.input += incoming - cache; this.output += out; this.cached += cache;
        this.micro += estimateCost({ input: incoming - cache, cacheRead: read, cacheWrite: write, output: out }, rate);
      }
    }
    const verdict = this.verdict();
    if (verdict === null) return;
    this.stopped = verdict;
    stop?.();
  }

  /** The verdict on a run that ended by itself: the last request may have
   * crossed the limit, and a message without a usage event is a request the
   * watch did not count. */
  final(answered: boolean): CopilotSpendStop | null {
    return this.stopped ?? this.verdict() ?? (this.messages > this.requests || (answered && this.requests === 0) ? "budget-unpriced" : null);
  }

  budget(): NonNullable<CodemuxResultBlock["budget"]> {
    return { limit_usd: this.limitUsd, spent_usd: this.usd, cost_source: this.source, requests: this.requests };
  }

  diagnostic(failure: CopilotSpendStop): string {
    const stopped = this.stopped !== null;
    if (failure === "budget-limit") {
      return `codemux: the run reached its spend limit of ${this.limitUsd} USD (${this.usd} USD ${this.source === "stated-price" ? "at the stated price" : "at list prices"} ` +
        `over ${this.requests} model request(s))${stopped ? "; copilot was stopped" : "; the last request crossed it"}`;
    }
    if (this.unpriced !== null) return `codemux: Copilot reported ${this.unpriced}, which codemux cannot price, so the spend limit cannot be kept${stopped ? "; copilot was stopped" : ""}`;
    return `codemux: Copilot's events hold ${this.messages} assistant message(s) and ${this.requests} usage event(s), so a model request was not counted and the spend limit was not kept`;
  }
}

/** The watch of an own-login run under a limit. A tried launch says on stderr that the carrier has no live proof. */
export function copilotSpendWatch(request: RunRequest, stated: ModelPrice | null): CopilotSpendWatch | undefined {
  if (request.maxBudgetUsd === undefined) return undefined;
  console.error(unprovenNotice(COPILOT_RECORD_BUDGET_CELL, "copilot"));
  return new CopilotSpendWatch(request.maxBudgetUsd, stated);
}

/** The result of a run the watch stopped. Copilot printed no terminal
 * event, so the envelope is codemux's: the codemux block with the counted
 * usage and the reason. */
export function copilotStoppedResult(result: RunResult, request: RunRequest, watch: CopilotSpendWatch, servedModel: string | null): RunResult {
  const failure = watch.stopped ?? "budget-unpriced", usage = watch.usage, diagnostic = watch.diagnostic(failure);
  const codemux: CodemuxResultBlock = {
    agent: "copilot", labels: request.labels ?? null, model_alias: request.modelAlias ?? null, model: request.model ?? null,
    served_model: servedModel, usage, session_id: null, recording: null, failure_code: failure,
    ...answerBlockFields(null), budget: watch.budget(),
  };
  return { ...result, success: false, exitCode: 1, usage, scanSurface: `${result.stdout}\n${result.stderr}`,
    ...(servedModel === null ? {} : { servedModel }), stderr: appendDiagnostic(result.stderr, diagnostic),
    stdout: request.resultJson ? `${JSON.stringify({ [COPILOT_ANSWER_FIELD]: "", model: null, usage, error: diagnostic, codemux })}\n` : "" };
}

/** Applies the watch to a run that ended by itself: the `budget` block, and the limit's verdict. */
export function withCopilotSpend(result: RunResult, request: RunRequest, watch: CopilotSpendWatch): RunResult {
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

/** What processRunResult reads of an observed run. */
export interface ObservedCopilotRun {
  usage?: ResultUsageBlock;
  evidence: { servedModel: string | null };
  spend?: CopilotSpendWatch;
}

/** processRunResult of an observed run: the stopped run's result, else the
 * adapter's own with the watch applied. A plain run under a limit prints
 * its answer, not the envelope. */
export function copilotObservedResult(result: RunResult, request: RunRequest, run: ObservedCopilotRun,
  process: (request: RunRequest, metrics: { usage: ResultUsageBlock; servedModel: string | null } | { error: string }) => RunResult): RunResult {
  const shaped: RunRequest = { ...request, resultJson: request.resultJson ?? false };
  if (run.spend?.stopped) return copilotStoppedResult(result, shaped, run.spend, run.evidence.servedModel);
  const processed = process(shaped, run.usage ? { usage: run.usage, servedModel: run.evidence.servedModel } : { error: "native usage is missing" });
  return run.spend ? withCopilotSpend(processed, shaped, run.spend) : processed;
}
