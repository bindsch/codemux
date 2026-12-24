/**
 * The usage statements of two wires that state them outside the shapes
 * wire.ts reads:
 *
 * - Ollama's own API (`/api/chat`, `/api/generate`): `prompt_eval_count`
 *   and `eval_count` at the top level of the response, with `done: true`.
 *   A stream is one JSON object per line (`application/x-ndjson`), and
 *   only its last object carries `done: true` and the counts. Ollama
 *   leaves `prompt_eval_count` out when the prompt was served from its
 *   cache, so a missing count is zero.
 * - Cohere's chat API. Version 2 (`/v2/chat`) states
 *   `usage.billed_units.input_tokens` and `.output_tokens`; a stream is
 *   an event stream whose `message-end` event carries them in
 *   `delta.usage`. Version 1 (`/v1/chat`) states `meta.billed_units`, and
 *   its line stream ends with a `stream-end` event that holds the whole
 *   response. Billed units are what Cohere charges for; `tokens` counts
 *   the same request with the system preamble Cohere adds, and is read
 *   only when the billed units are absent.
 *
 * Neither wire states cached tokens.
 */
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
/** A token count: a whole number the meter can add without loss. The one
 * test for every wire the meter reads (wire.ts imports it); a fraction or
 * a value past 2^53 is not a count, and its usage is invalid. */
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export interface OtherWireReading {
  /** The value is the last of its response. */
  ended: boolean;
  usage: { input: number; output: number } | "invalid" | null;
}

function counts(input: unknown, output: unknown): OtherWireReading["usage"] {
  const absent = (value: unknown): boolean => value === undefined || value === null;
  if ((!absent(input) && !isCount(input)) || (!absent(output) && !isCount(output))) return "invalid";
  return { input: isCount(input) ? input : 0, output: isCount(output) ? output : 0 };
}

function cohereUsage(holder: unknown): OtherWireReading["usage"] {
  if (!isObject(holder)) return null;
  const units = isObject(holder["billed_units"]) ? holder["billed_units"] : isObject(holder["tokens"]) ? holder["tokens"] : null;
  // Units without a token count (a search or classification unit) are not a model response's usage.
  if (units === null || (!("input_tokens" in units) && !("output_tokens" in units))) return null;
  return counts(units["input_tokens"], units["output_tokens"]);
}

/** Reads one JSON value of a response; null when it is of neither wire. */
export function readOtherWire(value: Json): OtherWireReading | null {
  if (typeof value["done"] === "boolean" && ("eval_count" in value || "prompt_eval_count" in value || "message" in value || "response" in value)) {
    if (value["done"] !== true) return { ended: false, usage: null };
    return { ended: true, usage: counts(value["prompt_eval_count"], value["eval_count"]) };
  }
  const type = value["type"] ?? value["event_type"];
  const ended = type === "message-end" || type === "stream-end";
  const delta = isObject(value["delta"]) ? value["delta"] : null;
  const response = isObject(value["response"]) ? value["response"] : null;
  const usage = cohereUsage(value["usage"]) ?? cohereUsage(delta?.["usage"]) ?? cohereUsage(value["meta"]) ?? cohereUsage(response?.["meta"]);
  return usage === null && !ended ? null : { ended: ended || (usage !== null && type === undefined), usage };
}

/** The JSON objects of a body with one per line; null when a line is not one. */
export function readLines(text: string): Json[] | null {
  const values: Json[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { return null; }
    if (!isObject(value)) return null;
    values.push(value);
  }
  return values.length > 1 ? values : null;
}
