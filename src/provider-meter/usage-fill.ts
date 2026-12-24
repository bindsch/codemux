/** Token counts the harness did not report, taken from the provider
 * meter's reading of the same run. Aider's analytics, for one, report
 * output tokens only; the meter read every response's usage on the way
 * back, so the other counts are known exactly. */
import type { ResultUsageBlock } from "../types.js";
import { billedError } from "./estimate.js";
import type { MeterSummary } from "./records.js";

type Counts = Pick<ResultUsageBlock, "input_tokens" | "output_tokens" | "cached_input_tokens" | "total_tokens">;

/**
 * The run's token counts as the meter read them, or null when the reading
 * is not the whole run: a request past the record bound, a model response
 * whose usage could not be read or that did not complete, or a sum outside
 * the safe integer range. An error response that cost nothing (a 429 whose
 * readable body states no usage) is no part of the counts and does not end
 * the reading, as in the cost estimate (estimate.ts, billedError).
 * `input_tokens` excludes the cache and the cache
 * read and write counts fold into `cached_input_tokens`, as everywhere
 * (ResultUsageBlock).
 */
export function meterTokenCounts(summary: MeterSummary): Counts | null {
  if ((summary.droppedRecords ?? 0) > 0) return null;
  const answered = summary.records.filter((record) => record.wire !== null && record.refused === null &&
    (record.status === null || (record.status >= 200 && record.status < 300) || billedError(record)));
  if (answered.length === 0) return null;
  let input = 0, cached = 0, output = 0;
  for (const record of answered) {
    if (record.usage === null || !record.complete || record.uncounted === true) return null;
    input += record.usage.input;
    cached += record.usage.cacheRead + record.usage.cacheWrite;
    output += record.usage.output;
  }
  const total = input + cached + output;
  if (![input, cached, output, total].every(Number.isSafeInteger)) return null;
  return { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: total };
}

/**
 * Fills the null token fields of a usage block from the meter's counts.
 * A field the harness reported is never replaced. Nothing is filled when a
 * reported field disagrees with the meter: the two then counted different
 * things, and mixing them would state a total neither of them measured.
 * Returns whether a field changed.
 */
export function fillTokenCounts(usage: Record<string, unknown>, counts: Counts | null): boolean {
  if (counts === null) return false;
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"] as const;
  for (const field of fields) {
    const reported = usage[field];
    if (reported !== null && reported !== undefined && reported !== counts[field]) return false;
  }
  let changed = false;
  for (const field of fields) {
    if (usage[field] === null || usage[field] === undefined) { usage[field] = counts[field]; changed = true; }
  }
  return changed;
}

/** Harnesses whose own output names no stop reason: Droid's stream-json
 * and Qwen Code's result line carry none (read live, 2026-12-23), so the
 * meter's reading of the provider's responses is the only signal. */
export const METER_TRUNCATION_AGENTS: ReadonlySet<string> = new Set(["droid", "qwen"]);

/** Whether the last model response the meter read named the output limit
 * as its stop reason, for a harness that reports no stop reason itself.
 * The last response is the one whose text ends the answer. */
export function meterLengthStop(agent: string, summary: MeterSummary): boolean {
  if (!METER_TRUNCATION_AGENTS.has(agent)) return false;
  const answered = summary.records.filter((record) => record.wire !== null && record.refused === null);
  return answered.at(-1)?.lengthStop === true;
}
