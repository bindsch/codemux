import type { RunRequest, RunResult } from "../types.js";
import { boundResultEnvelope, emptyUsage } from "./common.js";

/** The one answer field every `--result-json` envelope carries, whatever
 * the harness: the name the largest group of harnesses already uses. */
export const COMMON_ANSWER_FIELD = "result";

/** Each harness's own answer field. The table lives in index.ts, which
 * imports every builder; it hands the table over here when it loads, so
 * this module imports no builder and a builder's import chain that reaches
 * the launch's envelope steps cannot loop back through the table. Every
 * launch loads index.ts through the empty-answer rule (result-empty.ts). */
let nativeFields: Readonly<Partial<Record<string, string>>> = {};
export function registerAnswerFields(table: Readonly<Partial<Record<string, string>>>): void {
  nativeFields = table;
}

/**
 * Adds the common answer field to an envelope whose harness spells its
 * answer with another name (`response`, `content`, `reply`, `text`,
 * `llm_message`). The harness's own field stays, with the same value, so a
 * caller written for one harness keeps working and a caller written for
 * all of them reads `result`.
 *
 * Run by the launch as the last envelope step, after every builder, the
 * empty-answer rule, the provider meter and the cost estimate, so every
 * path that emits an envelope gets the field: ordinary runs, experiment
 * runs and failed runs. The value mirrors the harness's field exactly, a
 * null included. An envelope that already has a `result` key is left as it
 * is: codemux never overwrites a harness's own field. The envelope then
 * holds the answer twice; one past the capture bound is refused by the
 * rule every envelope path shares (common.ts).
 */
export function withCommonAnswerField(result: RunResult, request: RunRequest): RunResult {
  if (request.resultJson !== true || result.stdout === "") return result;
  const native = nativeFields[request.agent];
  if (native === undefined || native === COMMON_ANSWER_FIELD) return result;
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return result; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return result;
  const envelope = parsed as Record<string, unknown>;
  if (!(native in envelope) || COMMON_ANSWER_FIELD in envelope) return result;
  // Placed right after the harness's own field, so the two read together.
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(envelope)) {
    entries.push([key, value]);
    if (key === native) entries.push([COMMON_ANSWER_FIELD, value]);
  }
  const stdout = `${JSON.stringify(Object.fromEntries(entries))}\n`;
  return boundResultEnvelope(request.agent, { ...result, stdout }, result.usage ?? emptyUsage(), result.servedModel ?? null);
}
