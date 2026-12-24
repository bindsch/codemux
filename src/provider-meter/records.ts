/** What the provider meter keeps of a run: one record per forwarded or
 * refused request, and the run's totals (proxy.ts). Never a header, never
 * the key, never a prompt or an answer. */
import type { MeterStop, MeterWire } from "./policy.js";
import type { MeterUsage } from "./wire.js";

export interface MeterRecord {
  path: string;
  wire: MeterWire | null;
  status: number | null;
  requestedModel: string | null;
  servedModel: string | null;
  usage: MeterUsage | null;
  costUsd: number | null;
  /** Why the meter answered the request itself: a cap, a stop, a POST it
   * could not read as a model request ("unrecognized"), or a method or
   * path it does not forward ("not-forwarded", admission.ts). */
  refused: "context-cap" | "unrecognized" | "not-forwarded" | MeterStop | null;
  /** On a compaction call only (admission.ts): true when its usage could
   * not be read, so its spend is missing from the total. */
  uncounted?: boolean;
  loweredOutputCap: boolean;
  /** The response named the output limit as its stop reason (wire.ts). */
  lengthStop?: boolean;
  complete: boolean;
}

/** The stderr line for compaction calls whose usage the meter could not
 * read, or null without one. The provider bills such a call, the meter
 * cannot count it, and it does not stop the run (admission.ts): the spent
 * amount then reads low, and this line says so (review 30). */
export function uncountedLine(summary: MeterSummary): string | null {
  const uncounted = summary.records.filter((record) => record.uncounted === true).length;
  return uncounted === 0 ? null
    : `codemux: ${uncounted} compaction call(s) stated no usage the provider meter could read; their cost is not in the spent amount, so the spend limit was kept without them`;
}

export interface MeterSummary {
  records: MeterRecord[];
  /** The one model every model-naming response agreed on, else null. */
  servedModel: string | null;
  /** Every model name a response stated; more than one when they disagreed. */
  servedModels?: string[];
  /** A response named two models, or a model that is not a name. */
  servedModelConflict?: true;
  spentUsd: number;
  /** Why the meter stopped admitting requests, if it did. */
  stop: MeterStop | null;
  /** Requests refused before sending because their prompt estimate exceeded the context cap. */
  contextRefusals: number;
  /** Model requests the meter received, and those it priced. Counted over
   * the whole run, also past the bound of `records`. */
  modelRequests?: number;
  pricedRequests?: number;
  /** Requests past the bound of `records`, when there are any: the list
   * is then not the whole run, and no estimate is made from it. */
  droppedRecords?: number;
}
