/**
 * The list-price estimate for a harness call whose harness reported no
 * dollar cost (docs/results-and-usage.md, "Estimated cost"). Agy, Cursor,
 * Kimi, and most Codex runs report token counts only, so a mixed
 * panel had no total. The estimate prices those counts with the dated
 * table below and is stored apart from `cost_usd`, which stays what the
 * harness reported and is never filled from a price.
 *
 * What the estimate is not: a bill. A subscription pays for most of these
 * calls. It prices the standard tier and the short-context price, because
 * a ledger record sums every request of a run and the long-context price
 * depends on the size of each single request. `cached_input_tokens` folds
 * cache reads and cache writes together, and the whole count is priced as
 * cache reads, so a run that wrote a large cache is underestimated.
 *
 * No estimate, never a guess, when: the harness reported a cost (even
 * zero); the agent is not one of ESTIMATED_AGENTS; the record is a
 * session's closing record (a session is estimated turn by turn); the call
 * went to a provider override, whose endpoint sets its own prices; no
 * model is known (the harness ran its default and named none); the model
 * has no table entry; or the input, cached-input, output, or total count
 * is unreported. When the harness names no served model, the requested
 * model prices the call.
 */
import { withCommonAnswerField } from "./result-envelope/common-answer.js";
import { baseModelId, estimateCost, isSnapshotOf, priceFor, type ModelPrice } from "./complete/prices.js";
import { emptyUsage, envelopePastCaptureBound } from "./result-envelope/common.js";
import type { AgentId, ResultUsageBlock, RunRequest, RunResult } from "./types.js";
import { markOverflowed, overflowedFields } from "./usage-overflow.js";
import { sanitizeReportedString } from "./call-log.js";
import { cursorListPriceModel } from "./cursor-effort.js";

/** The day the estimate-only prices below were read from the providers'
 * pages:
 * - OpenAI: https://developers.openai.com/api/docs/pricing (standard tier,
 *   short context)
 * - Google: https://ai.google.dev/gemini-api/docs/pricing (paid tier,
 *   standard) */
export const ESTIMATE_PRICES_AS_OF = "2026-11-29";

/** A price the provider's page dates: `price` for calls that started
 * before `before` (an ISO date, midnight UTC), `then` from that instant
 * on. A null `then` is a price the page announces as ending without
 * stating its successor: later calls have no estimate. */
interface DatedPrice {
  before: string;
  price: ModelPrice;
  then: ModelPrice | null;
}

const openai = (input: number, output: number, cachedInput: number): ModelPrice => ({ input, output, cachedInput });

/**
 * Models `codemux complete` does not serve from its own table
 * (src/complete/prices.ts leaves them out because it cannot price their
 * cache writes or long-context tier exactly, and it refuses what it
 * cannot price). An estimate tolerates that inexactness and says so.
 */
const ESTIMATE_ONLY: Readonly<Record<string, ModelPrice | DatedPrice>> = Object.freeze({
  "gpt-6.2-astra": openai(8, 40, 0.4),
  "gpt-6.2-sol": openai(2, 10, 0.1),
  "gpt-6.1-sol": openai(2, 10, 0.1),
  "gpt-6.1-terra": openai(1, 5, 0.05),
  "gpt-6-astra": openai(10, 50, 1),
  "gpt-6-sol": openai(2, 10, 0.2),
  "gpt-6-luna": openai(0.1, 0.5, 0.01),
  // Promotional price "available until November 30, 2026"; the page states
  // no regular price, so later calls are not estimated.
  "gpt-5.6-sol": { before: "2026-12-01", price: openai(4, 20, 0.4), then: null },
  "gpt-5.6-terra": openai(2, 12, 0.2),
  "gpt-5.6-luna": openai(0.2, 1.2, 0.02),
  "gpt-5.5": openai(5, 30, 0.5),
  "gpt-5.4": openai(2.5, 15, 0.25),
  "gpt-5.3-codex": openai(1.75, 14, 0.175),
  "gemini-4-neon": openai(3, 15, 0.15),
  "gemini-4-hydrogen": openai(1.5, 7.5, 0.075),
  "gemini-4-argon": { before: "2026-12-01", price: openai(2, 10, 0.1), then: openai(4, 20, 0.2) },
  "gemini-4-carbon": { before: "2026-12-01", price: openai(2, 10, 0.1), then: openai(4, 20, 0.2) },
  "gemini-3.8-flash": { before: "2027-01-01", price: openai(0.75, 3.75, 0.075), then: openai(1.5, 7.5, 0.15) },
});

/** The agents whose calls are estimated: those that report all four
 * token counts for one model and, on most runs, no dollar cost (Codex can
 * report a native cost; a call with a reported cost is never estimated).
 * Every other agent is left out for a stated reason. Qwen's wire omits the
 * cache-write count, so its cached and total counts are always unknown. claude and zai report their own figure, on the run or
 * on the session's closing record. opencode, pi, cline, goose, and aider
 * report a cost when they have one, and a null there can mean several
 * models. Copilot sums the tokens of every model a run used. Gemini CLI's
 * output count leaves out thinking tokens, which Google bills as output.
 * Droid reports `thinking_tokens` beside `output_tokens`, and no recorded
 * sample shows whether the output count includes them, so it is left out
 * until one does.
 * Agy is estimated: its `output_tokens` already includes `thinking_tokens`
 * (the documented sample in tests/helpers/result-envelope.ts reports 657
 * output tokens, 616 of them thinking, for a reply of about 41 tokens). */
const ESTIMATED_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["codex", "agy", "cursor", "kimi"]);

/** Whether a record of this agent can carry an estimate at all. */
export function isEstimatedAgent(agent: AgentId | null): boolean {
  return agent !== null && ESTIMATED_AGENTS.has(agent);
}

/** What the estimator reads of a call: a ledger record satisfies it. The
 * outcome fields decide whether zero token counts are placeholders
 * (unmeasuredUsage); a caller that leaves them out states a success. */
export interface EstimableCall {
  ts: string;
  agent: AgentId | null;
  model: string | null;
  model_effective: string | null;
  provider: string;
  usage: ResultUsageBlock;
  kind?: string;
  exit_code?: number | null;
  finish?: string | null;
}

function estimatePrice(model: string, ts: string): ModelPrice | null {
  const listed = priceFor(model, null);
  if (listed !== null) {
    // The short-context price only (see the file comment).
    const { longContext: _unused, ...short } = listed;
    return short;
  }
  const id = baseModelId(model);
  if (!Object.hasOwn(ESTIMATE_ONLY, id)) return null;
  const entry = ESTIMATE_ONLY[id]!;
  if (!("before" in entry)) return entry;
  // Instants, not strings: the ledger reader accepts timestamps with a
  // UTC offset, which do not sort as text against a UTC date.
  const started = Date.parse(ts);
  if (!Number.isFinite(started)) return null;
  return started < Date.parse(`${entry.before}T00:00:00Z`) ? entry.price : entry.then;
}

/** The price for a call: the served model's when the harness named one
 * and it is priced; else the requested model's, when none was served or
 * the served one is a dated snapshot of the requested alias (`gpt-4o`
 * served as `gpt-4o-2024-08-06`), which the provider bills as the alias. */
function callPrice(call: EstimableCall): ModelPrice | null {
  let served = call.model_effective === "" ? null : call.model_effective;
  let requested = call.model === "" ? null : call.model;
  if (call.agent === "cursor") {
    // Cursor's ids carry its own prefix, a tier and a thinking marker
    // (src/cursor-effort.ts). A fast id has no list price here.
    if (served !== null && (served = cursorListPriceModel(served)) === null) return null;
    if (requested !== null) requested = cursorListPriceModel(requested);
  }
  if (served !== null) {
    const price = estimatePrice(served, call.ts);
    if (price !== null) return price;
    if (requested === null || !isSnapshotOf(served, requested)) return null;
  }
  return requested === null ? null : estimatePrice(requested, call.ts);
}

/** The estimate in USD for one call, or null when the rules in the file
 * comment leave it unknown. The served model prices the call when the
 * harness named one, else the requested model. */
export function estimateCallCost(call: EstimableCall): number | null {
  if (call.usage.cost_usd !== null) return null;
  if (!isEstimatedAgent(call.agent)) return null;
  // A session is estimated turn by turn. Its closing record sums turns
  // that may have been served by different models and names none.
  if (call.kind === "session") return null;
  if (call.provider !== "default") return null;
  // Zero placeholders are unknown counts, not a $0 call: this also keeps a
  // line an older writer stored with a failed call's zeros unestimated.
  const { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_tokens: total } =
    settleUnmeasuredUsage(callUnmeasurable(call), call.usage);
  // A complete report only: an unreported cached count is not zero cached
  // tokens, and a null total marks a sum that some part did not report.
  if (input === null || output === null || cached === null || total === null) return null;
  const price = callPrice(call);
  if (price === null) return null;
  const usd = estimateCost({ input, cacheRead: cached, cacheWrite: 0, output }, price);
  return Number.isFinite(usd) ? usd : null;
}

/** The estimate `codemux calls` shows for a record: the one the writer
 * stored, never a new calculation. A line written before the field existed
 * shows none: an old line cannot say whether its provider `default` was an
 * override host of that name, and a stored figure and a displayed one must
 * not differ. A record with a reported cost has none. Neither has a record
 * of an agent outside ESTIMATED_AGENTS: an estimate an earlier version
 * stored for an agent since removed (Droid, in 2.0.8) is not shown or
 * summed. */
export function recordCostEstimate(record: { agent: AgentId | null; usage: ResultUsageBlock }): number | null {
  if (record.usage.cost_usd !== null || !isEstimatedAgent(record.agent)) return null;
  const stored = record.usage.cost_estimate_usd;
  return typeof stored === "number" ? stored : null;
}

/**
 * The one rule for zero placeholders (docs/results-and-usage.md, "Failed
 * calls that report zeros"). A harness's error result carries zero token
 * counts that are placeholders, not a measurement: a zai run that failed
 * after three minutes of requests reported 0 tokens and $0. When
 * `unmeasurable` holds and every reported token count is zero, the token
 * counts are unknown. A zero cost beside them is unknown too; a positive
 * cost is kept, because claude and zai report a session-lifetime figure
 * that a failed turn after a paid one still carries. Returns the same
 * object when nothing changes.
 */
export function settleUnmeasuredUsage(unmeasurable: boolean, usage: ResultUsageBlock): ResultUsageBlock {
  if (!unmeasurable) return usage;
  // A token count past the safe range is null and marked
  // (usage-overflow.ts): that null is an overflow, not a placeholder, and
  // the mark lives on this object, so the block passes through untouched.
  // An overflowed cost says nothing about the token counts: the rule
  // applies, and the new block carries the cost's mark.
  const marks = overflowedFields(usage);
  if (marks.some((field) => field !== "cost_usd")) return usage;
  const counts = [usage.input_tokens, usage.output_tokens, usage.cached_input_tokens, usage.total_tokens];
  if (!counts.some((count) => count === 0) || counts.some((count) => count !== null && count !== 0)) return usage;
  return markOverflowed({ ...emptyUsage(), cost_usd: usage.cost_usd === 0 ? null : usage.cost_usd }, marks);
}

/** Whether a record reported any token count that is a measurement: a
 * count that is not null once zero placeholders are settled. A measured
 * zero counts. */
export function reportedTokens(call: EstimableCall): boolean {
  const usage = settleUnmeasuredUsage(callUnmeasurable(call), call.usage);
  return [usage.input_tokens, usage.output_tokens, usage.cached_input_tokens, usage.total_tokens]
    .some((count) => count !== null);
}

/** Whether a call's zero token counts are placeholders: the call failed
 * (nonzero exit, or a turn that ended `failed`), or the record is a
 * session's closing record. A session total of exactly zero tokens
 * measured nothing: no turn ran, or only failed turns' placeholders were
 * summed, whatever the session's own exit code. */
function callUnmeasurable(call: EstimableCall): boolean {
  return (call.exit_code !== undefined && call.exit_code !== null && call.exit_code !== 0) ||
    call.finish === "failed" || call.kind === "session";
}

/** The usage block the ledger stores for a call: zero placeholders become
 * unknown, and a call codemux can price gains `cost_estimate_usd`. The
 * field is absent otherwise; a value the caller passed in is never kept. */
export function settledLedgerUsage(record: EstimableCall): ResultUsageBlock {
  const { cost_estimate_usd: _incoming, ...reported } = settleUnmeasuredUsage(callUnmeasurable(record), record.usage);
  const estimate = estimateCallCost({ ...record, usage: reported });
  return estimate === null ? reported : { ...reported, cost_estimate_usd: estimate };
}

/**
 * Settles a finished run's usage the way the ledger does, on the result
 * and in a `--result-json` envelope's `codemux.usage` block, so a caller
 * that reads the envelope gets what the ledger stores: a failed run's zero
 * placeholders become unknown (settleUnmeasuredUsage, judged by the run's
 * final exit code, for every harness), and a call codemux can price gains
 * `cost_estimate_usd`.
 * Run by the launch after the adapter built the envelope, because only the
 * launch knows the provider and the final exit code. The envelope is
 * rewritten only when parsing and serializing it reproduces its exact
 * bytes (every builder serializes with JSON.stringify, so the harness's
 * own fields cannot change) and the result still fits the capture bound;
 * otherwise the envelope passes through as built.
 */
export function withEnvelopeCostEstimate(
  result: RunResult,
  provider: string,
  request: RunRequest,
  startedAt: number
): RunResult {
  // The last envelope step of every launch path: the common answer field
  // goes on after the usage is settled (result-envelope/common-answer.ts).
  return withCommonAnswerField(settledEnvelope(result, provider, request, startedAt), request);
}

function settledEnvelope(
  result: RunResult,
  provider: string,
  request: RunRequest,
  startedAt: number
): RunResult {
  const usage = result.usage;
  if (usage === undefined || usage === null) return result;
  const settled = settleUnmeasuredUsage(result.exitCode !== 0, usage);
  if (settled !== usage) {
    return { ...rewriteEnvelopeUsage(result, request, (block) => Object.assign(block, settled), true), usage: settled };
  }
  if (request.resultJson !== true) return result;
  const estimate = estimateCallCost({
    ts: new Date(startedAt).toISOString(),
    agent: request.agent,
    // As the ledger stores them (call-log.ts strips terminal controls).
    model: sanitizeReportedString(request.model ?? null),
    model_effective: sanitizeReportedString(result.servedModel ?? null),
    provider,
    usage,
    exit_code: result.exitCode,
  });
  if (estimate === null) return result;
  return rewriteEnvelopeUsage(result, request, (block) => {
    if (block.cost_usd !== null) return;
    // The provider meter's estimate (provider-meter/estimate.ts) is kept:
    // it priced the provider's own per-response usage. Where the meter
    // could not price the run, this list-price estimate replaces its null.
    if (block.cost_source === "provider-meter") {
      if (typeof block.cost_estimate_usd === "number") return;
      delete block.cost_source;
      delete block.cost_estimate_reason;
    }
    block.cost_estimate_usd = estimate;
  });
}

/** Applies `change` to the envelope's `codemux.usage` block under the
 * byte-exactness and capture-bound rules above. With `mirror`, a top-level
 * `usage` object that equals the block gets the same change: some builders
 * (Cursor, Qwen, Pi, Goose) emit the normalized block there as well, and
 * the two copies must not disagree. A harness's own differently shaped
 * `usage` (Claude's) never equals the block and is left as received. */
function rewriteEnvelopeUsage(
  result: RunResult,
  request: RunRequest,
  change: (block: Record<string, unknown>) => void,
  mirror = false
): RunResult {
  if (request.resultJson !== true) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return result;
  }
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(parsed) || !isRecord(parsed.codemux) || !isRecord(parsed.codemux.usage)) return result;
  if (`${JSON.stringify(parsed)}\n` !== result.stdout) return result;
  const twin = mirror && isRecord(parsed.usage) &&
    JSON.stringify(parsed.usage) === JSON.stringify(parsed.codemux.usage) ? parsed.usage : null;
  change(parsed.codemux.usage);
  if (twin !== null) change(twin);
  const stdout = `${JSON.stringify(parsed)}\n`;
  return stdout === result.stdout || envelopePastCaptureBound(stdout) ? result : { ...result, stdout };
}
