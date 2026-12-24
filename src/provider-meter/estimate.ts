/**
 * The cost estimate of a metered run. The meter prices each model response
 * it forwards (proxy.ts): at the cost the endpoint reported, else at the
 * operator's stated price, else at codemux's price table. The sum is an
 * estimate computed by codemux, never the harness's own figure, so it is
 * written to `usage.cost_estimate_usd` with `cost_source:
 * "provider-meter"` and only beside a null `cost_usd`. A run the meter
 * cannot price in full gets a null estimate and the reason.
 */
import type { MeterPolicy } from "./policy.js";
import type { MeterSummary } from "./proxy.js";

/** What priced the estimate: the endpoint's own reported cost on every
 * response, or token counts at the operator's stated price or at codemux's
 * price table (a response that reported its own cost keeps that cost). */
export type MeterPriceBasis = "endpoint" | "stated" | "table";
export type MeterEstimateReason = "no-model-request" | "incomplete-usage" | "no-price";

export type MeterEstimate =
  | { usd: number; price: MeterPriceBasis; reason: null }
  | { usd: null; price: null; reason: MeterEstimateReason };

/** Whether an error response (a status outside 2xx) is part of the run's
 * spend: the meter charged it, it stated usage the meter could not price,
 * or its body could not be read (proxy.ts, settleError). An error whose
 * readable body stated no usage cost nothing and is left out. */
export function billedError(record: MeterSummary["records"][number]): boolean {
  return record.costUsd !== null || record.usage !== null || !record.complete;
}

/** The estimate over a run's records, or null when the run's policy
 * prices nothing (a test-built policy without a price). A refused request
 * was not sent and does not count. Every other model request counts when
 * it was answered with a 2xx or never answered, and an error response
 * counts when it was billed or may have been: the estimate covers every
 * record the meter charged, so it agrees with the meter's `spentUsd`
 * (review 22). */
export function meterEstimate(summary: MeterSummary, policy: MeterPolicy): MeterEstimate | null {
  if (policy.price === undefined && policy.budget === undefined) return null;
  const answered = summary.records.filter((record) =>
    record.wire !== null && record.refused === null &&
    (record.status === null || (record.status >= 200 && record.status < 300) || billedError(record)));
  // Past the record bound the list is not the whole run. A POST the meter
  // cannot read is never forwarded (admission.ts), so no billed request
  // is missing from the records.
  if ((summary.droppedRecords ?? 0) > 0) return { usd: null, price: null, reason: "incomplete-usage" };
  if (answered.length === 0) return { usd: null, price: null, reason: "no-model-request" };
  const unpriced = answered.find((record) => record.costUsd === null);
  if (unpriced !== undefined) {
    return { usd: null, price: null, reason: unpriced.usage === null || !unpriced.complete ? "incomplete-usage" : "no-price" };
  }
  const usd = answered.reduce((sum, record) => sum + record.costUsd!, 0);
  // A response that stated a charge and no counts is recorded with its cost and no usage (proxy.ts): the endpoint priced it.
  const tokens = answered.some((record) => record.usage !== null && record.usage.reportedCostUsd === null);
  return { usd, price: tokens ? (policy.priceStated === true ? "stated" : "table") : "endpoint", reason: null };
}

/** Writes the estimate into an envelope's `codemux.usage` block, and into
 * a top-level `usage` that is the same block (some builders emit both).
 * A harness-reported `cost_usd` is left alone: the estimate exists only
 * beside a null one. Returns whether anything was written. */
export function writeMeterEstimate(envelope: Record<string, unknown>, codemux: Record<string, unknown>, estimate: MeterEstimate): boolean {
  const usage = codemux.usage;
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return false;
  const block = usage as Record<string, unknown>;
  if (block.cost_usd !== null && block.cost_usd !== undefined) return false;
  const top = envelope.usage;
  const mirrored = typeof top === "object" && top !== null && JSON.stringify(top) === JSON.stringify(block);
  const fields = {
    cost_estimate_usd: estimate.usd, cost_source: "provider-meter",
    ...(estimate.usd === null ? { cost_estimate_reason: estimate.reason } : { cost_estimate_price: estimate.price }),
  };
  Object.assign(block, fields);
  if (mirrored) Object.assign(top as Record<string, unknown>, fields);
  return true;
}
