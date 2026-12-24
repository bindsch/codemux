/**
 * What the provider meter reads from one model response: the model the
 * endpoint named and the token usage it reported. The reader recognizes
 * the response by its shape, not by the harness, so one reader serves
 * every wire a harness speaks to an override endpoint (`MeterWire`,
 * policy.ts):
 *
 * - OpenAI chat completions: `model`, `usage.prompt_tokens` (cache
 *   included), `usage.completion_tokens`;
 * - OpenAI Responses: `response.model` and `response.usage` on stream
 *   events, the same two at the top level otherwise; `input_tokens`
 *   includes the cached part (`input_tokens_details.cached_tokens`), and
 *   `total_tokens` is at most the input and output counts together;
 * - Anthropic Messages: `message.model` and `message.usage` on
 *   `message_start`, `usage.output_tokens` on `message_delta`;
 *   `input_tokens` excludes the cache counts;
 * - Gemini generateContent: `modelVersion` and `usageMetadata`
 *   (`toolUsePromptTokenCount` is billed as input, `thoughtsTokenCount`
 *   as output; the parts must add up to `totalTokenCount`);
 * - Ollama's own API and Cohere's chat API (wire-other.ts).
 *
 * An OpenAI response whose final stated `service_tier` is a named tier
 * other than `default` or `flex` (`priority`, `scale`) was billed at a
 * price the table does not hold, so its usage has no table price. No
 * tier, or an `auto` that the response never resolved, is priced at the
 * table price.
 *
 * The served model is the endpoint's own statement in its response body.
 * A response that names two models, or a malformed count, yields no
 * reading for that field: unknown, never a guess.
 *
 * A stream is a full report only when it carries its wire's own terminal
 * event, no error event, and no data event that fails to parse: `[DONE]` on chat completions,
 * `response.completed` or `response.incomplete` on Responses,
 * `message_stop` on Anthropic Messages, a candidate with a
 * `finishReason` on Gemini. A stream cut before that has counters from
 * its first events only, so it is not priced.
 */
import { MAX_SSE_EVENT_BYTES, readSse } from "../complete/sse.js";
import { isCount, readLines, readOtherWire } from "./wire-other.js";
import { sniffEventStream } from "./wire-sniff.js";
import { isLengthStop } from "../answer-complete.js";
import type { PricedTokens } from "../complete/prices.js";
import { maxTokens } from "../complete/cumulative-usage.js";
import { tierPriced } from "../complete/response-accounting.js";
import { anthropicPriceKnown, hasNativeToolCharge, usageFromOpenAI } from "../complete/usage.js";

type Json = Record<string, unknown>;

export interface MeterUsage extends PricedTokens {
  /** A charge the endpoint itself reported (OpenRouter `usage.cost`). */
  reportedCostUsd: number | null;
  /** False when the usage names a billing dimension the token prices do
   * not cover (audio or cache-write tokens on chat completions; one-hour
   * cache writes, server tools, or a non-standard tier on Anthropic).
   * Such usage is priced only by a charge the endpoint reported. */
  priceKnown: boolean;
  /** The endpoint stated a charge and no token counts: the counts here
   * are placeholders, and the record keeps the charge without a usage. */
  chargeOnly?: true;
}

/** A whole response body the meter will parse; larger ones are forwarded unread. */
export const MAX_METERED_BODY_BYTES = MAX_SSE_EVENT_BYTES;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A count that may be absent: absent is zero, anything else must be a count. */
function optional(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return isCount(value) ? value : null;
}

export class ResponseReading {
  private model: string | null = null;
  private modelConflict = false;
  /** Every model name the response stated, in the order first seen. */
  private readonly models = new Set<string>();
  private counts: MeterUsage | null = null;
  /** The charge the endpoint reported, from whichever usage event carried
   * it. Kept apart from the counts: an endpoint may send the counts and
   * the charge in separate events, in either order. */
  private charge: number | null = null;
  private countsInvalid = false;
  private priceUnknown = false;
  /** The last `service_tier` the response stated. A Responses stream
   * repeats the requested `auto` on its first events and names the tier
   * that served on the last: seen live on 2026-12-11 with Codex on the
   * ChatGPT backend, `auto` on `response.created` and
   * `response.in_progress`, `default` on `response.completed`. */
  private tier: unknown;
  /** A usage statement of this response named a total its parts do not
   * explain: a Gemini `totalTokenCount` the parts do not add up to, an
   * OpenAI `total_tokens` above input plus output, or a `total_tokens`
   * with no parts at all. The tokens behind the difference are in a field
   * the meter does not read, so the usage has no table price. Once set it
   * stays set for the response: the counters keep their largest values
   * (cumulative-usage.ts), so a later statement that adds up does not
   * explain the earlier one (review 22). */
  private unreconciled = false;
  /** The response held at least one JSON value: a stream that carried one
   * and was cut may have been billed, whatever usage it stated (proxy.ts, settleError). */
  carried = false;
  private ended = false;
  private failed = false;
  private cutAtLimit = false;

  /** The response named the output limit as its stop reason: a chat
   * `finish_reason` of `length`, a Messages `stop_reason` of `max_tokens`,
   * a Responses `incomplete_details.reason` of `max_output_tokens`, or a
   * Gemini `finishReason` of `MAX_TOKENS` (isLengthStop). */
  get lengthStop(): boolean {
    return this.cutAtLimit;
  }

  private stopReasons(value: Record<string, unknown>): void {
    const reasons: unknown[] = [value["stop_reason"]];
    for (const key of ["delta", "incomplete_details", "response", "message"]) {
      const member = value[key];
      if (!isObject(member)) continue;
      reasons.push(member["stop_reason"], key === "incomplete_details" ? member["reason"] : undefined);
      if (isObject(member["incomplete_details"])) reasons.push(member["incomplete_details"]["reason"]);
    }
    for (const key of ["choices", "candidates"]) {
      const list = value[key];
      if (Array.isArray(list)) for (const entry of list) if (isObject(entry)) reasons.push(entry["finish_reason"], entry["finishReason"]);
    }
    if (reasons.some(isLengthStop)) this.cutAtLimit = true;
  }
  /** Gemini candidates (by index) that have sent a chunk without a `finishReason` yet. */
  private readonly geminiOpen = new Set<number>();
  private geminiLast = false;
  /** Some Gemini candidate has stated a `finishReason`. */
  private geminiFinished = false;
  /** An Anthropic `message_delta` stated the final usage. */
  private anthropicFinal = false;

  /** The value observed last was the final chunk of a Gemini stream: a
   * candidate has finished, no candidate seen so far is still
   * unfinished, and this value states the usage. A finishing chunk without
   * `usageMetadata` is not final for the reader: the counts may follow.
   * Only such a value ends the response (`terminated`): a stream cut
   * after a finish without usage, or with a candidate still open, holds
   * partial counts and is not priced from them (review 26). */
  get geminiSettled(): boolean {
    return this.geminiLast;
  }

  /** The response named two different models, or a model that is not a
   * name: which model served it is unknown, so it has no price. */
  get servedModelConflict(): boolean {
    return this.modelConflict;
  }

  /** The response carried its wire's terminal event and no error event. */
  get terminated(): boolean {
    return this.ended && !this.failed;
  }

  /** The response carried an error event or an error body. */
  get errored(): boolean {
    return this.failed;
  }

  /** The stream stated its own end: a terminal event or an error event.
   * A stream without either was cut, and its usage is not a full report. */
  get closed(): boolean {
    return this.ended || this.failed;
  }

  /** The chat-completions stream sentinel `data: [DONE]`. */
  done(): void {
    this.ended = true;
  }

  /** An SSE block named `error`, whatever its data. */
  fail(): void {
    this.failed = true;
  }

  /** Whether the final stated tier is billed at the table price. Only a
   * named tier the table has no price for (`priority`, `scale`, any other
   * name) is not. `default` and `flex` are, and so is no tier at all or an
   * `auto` that no later event resolved: the endpoint named no premium tier. */
  private get tierAtTablePrice(): boolean {
    return this.tier === "auto" || tierPriced(this.tier);
  }

  get servedModel(): string | null {
    return this.modelConflict ? null : this.model;
  }

  /** Every model name the response stated: more than one on a conflict. */
  get namedModels(): string[] {
    return [...this.models];
  }

  /** The largest value each cumulative counter reached over the usage
   * events (cumulative-usage.ts), with the largest reported charge of any:
   * a reported charge is never replaced by an estimate from the tokens. */
  get usage(): MeterUsage | null {
    return this.countsInvalid || this.counts === null ? null : { ...this.counts, reportedCostUsd: this.charge,
      priceKnown: !this.priceUnknown && !this.unreconciled && this.tierAtTablePrice };
  }

  /** The response stated usage in any form: counts, a charge, or a usage
   * member the reader could not take as either. */
  get usageStated(): boolean {
    return this.counts !== null || this.charge !== null || this.countsInvalid || this.unreconciled;
  }

  /** The charge the endpoint reported, when the usage it came with was
   * readable. Stated apart from `usage`, which is null without counts: an
   * error body may carry the charge alone. */
  get reportedCharge(): number | null {
    return this.countsInvalid ? null : this.charge;
  }

  /** What a response is charged by: its usage, or the reported charge
   * alone when the endpoint stated no counts (`usage: {"cost": 0.01}`).
   * Successful and error responses both settle on this, so neither path
   * drops a charge the other keeps (review 27). */
  get billable(): MeterUsage | null {
    return this.usage ?? (this.reportedCharge === null ? null
      : { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reportedCostUsd: this.reportedCharge, priceKnown: false, chargeOnly: true });
  }

  /** Counters within one response only grow: a later, smaller statement
   * never lowers a count already read (cumulative-usage.ts). */
  private kept(next: MeterUsage): MeterUsage {
    return { ...next, ...maxTokens(this.counts, next) };
  }

  /** One JSON value of the response: the whole body, or one stream event. */
  observe(value: unknown): void {
    this.carried = true;
    if (Array.isArray(value)) {
      for (const entry of value) this.observe(entry);
      return;
    }
    if (!isObject(value)) return;
    const type = value["type"];
    if (type === "error" || type === "response.failed" || isObject(value["error"])) this.failed = true;
    // Anthropic states the final usage in `message_delta`. A `message_stop`
    // without one leaves only the opening counts of `message_start`.
    if (type === "message_delta" && isObject(value["usage"])) this.anthropicFinal = true;
    if (type === "response.completed" || type === "response.incomplete" || (type === "message_stop" && this.anthropicFinal)) this.ended = true;
    this.stopReasons(value);
    let finished = false;
    if (Array.isArray(value["candidates"])) {
      value["candidates"].forEach((candidate, position) => {
        if (!isObject(candidate)) return;
        const index = isCount(candidate["index"]) ? candidate["index"] : position;
        if (typeof candidate["finishReason"] === "string" && candidate["finishReason"] !== "") {
          finished = true;
          this.geminiOpen.delete(index);
        } else {
          this.geminiOpen.add(index);
        }
      });
    }
    if (finished) this.geminiFinished = true;
    this.geminiLast = this.geminiFinished && this.geminiOpen.size === 0 && isObject(value["usageMetadata"]);
    if (this.geminiLast) this.ended = true;
    const containers = [value, value["response"], value["message"]].filter(isObject);
    // An Anthropic content block of a tool the endpoint ran itself (a
    // server tool call, its result, a container upload) has a charge the
    // token prices do not hold, whether or not the usage names it.
    if (hasNativeToolCharge(value["content_block"])) this.priceUnknown = true;
    for (const container of containers) {
      if (Array.isArray(container["content"]) && container["content"].some(hasNativeToolCharge)) this.priceUnknown = true;
      this.name(container["model"]);
      const tier = container["service_tier"];
      // The final statement decides (tierAtTablePrice).
      if (tier !== undefined && tier !== null) this.tier = tier;
      if (container["usage"] !== undefined && container["usage"] !== null) this.count(container["usage"]);
    }
    this.name(value["modelVersion"]);
    if (value["usageMetadata"] !== undefined && value["usageMetadata"] !== null) this.gemini(value["usageMetadata"]);
    this.other(value);
  }

  /** Ollama's own API and Cohere's chat API (wire-other.ts). */
  private other(value: Record<string, unknown>): void {
    const read = readOtherWire(value);
    if (read === null) return;
    if (read.ended) this.ended = true;
    if (read.usage === "invalid") this.countsInvalid = true;
    else if (read.usage !== null) this.counts = this.kept({ ...read.usage, cacheRead: 0, cacheWrite: 0, reportedCostUsd: null, priceKnown: true });
  }

  private name(model: unknown): void {
    // An empty name is no statement: an Azure OpenAI chat stream opens
    // with `"model": ""` on its content-filter chunk and names the model
    // on the chunks after it.
    if (model === undefined || model === null || model === "") return;
    if (typeof model !== "string") { this.modelConflict = true; return; }
    if (this.model !== null && this.model !== model) this.modelConflict = true;
    this.model = model;
    this.models.add(model);
  }

  private count(usage: unknown): void {
    if (!isObject(usage)) { this.countsInvalid = true; return; }
    // The charge is read from every usage event, with or without counts
    // (OpenRouter `usage.cost`). A stream's events are cumulative, so the
    // largest charge stated is the response's. A charge that is not an
    // amount leaves the spend unknown.
    const cost = usage["cost"];
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) this.charge = Math.max(this.charge ?? 0, cost);
    else if (cost !== undefined && cost !== null) { this.countsInvalid = true; return; }
    if ("prompt_tokens" in usage || "completion_tokens" in usage) {
      const read = usageFromOpenAI(usage);
      if (read === null) return;
      if (read.fieldsValid === false || read.inputKnown === false || read.outputKnown === false) { this.countsInvalid = true; return; }
      // Audio and cache-write tokens have prices the table does not hold.
      if (read.priceKnown === false) this.priceUnknown = true;
      this.counts = this.kept({ input: read.input, cacheRead: read.cacheRead, cacheWrite: read.cacheWrite, output: read.output,
        reportedCostUsd: read.reportedCostUsd, priceKnown: true });
      return;
    }
    const total = usage["total_tokens"];
    if (!("input_tokens" in usage) && !("output_tokens" in usage)) {
      // A total without its parts states that tokens were used and not
      // which kind: usage without a table price, never no usage.
      if (total !== undefined && total !== null && !isCount(total)) this.countsInvalid = true;
      else if (isCount(total) && total > 0) this.unreconciled = true;
      return;
    }
    const responses = "input_tokens_details" in usage || "output_tokens_details" in usage || "total_tokens" in usage;
    const output = optional(usage["output_tokens"]);
    if (responses) {
      const details = usage["input_tokens_details"];
      const cached = isObject(details) ? optional(details["cached_tokens"]) : details === undefined || details === null ? 0 : null;
      if (!isCount(usage["input_tokens"]) || output === null || cached === null || cached > usage["input_tokens"] ||
        (total !== undefined && total !== null && !isCount(total))) {
        this.countsInvalid = true;
        return;
      }
      // A total above input plus output names tokens neither count holds.
      if (isCount(total) && total > usage["input_tokens"] + output) this.unreconciled = true;
      this.counts = this.kept({ input: usage["input_tokens"] - cached, cacheRead: cached, cacheWrite: 0, output, reportedCostUsd: null, priceKnown: true });
      return;
    }
    // Anthropic: `message_start` carries the input side, `message_delta`
    // the cumulative output; a field an event leaves out keeps its value.
    const previous = this.counts;
    const pick = (field: string, kept: number | undefined): number | null =>
      field in usage ? (isCount(usage[field]) ? usage[field] : usage[field] === null ? kept ?? 0 : null) : kept ?? 0;
    const input = pick("input_tokens", previous?.input);
    const cacheRead = pick("cache_read_input_tokens", previous?.cacheRead);
    const cacheWrite = pick("cache_creation_input_tokens", previous?.cacheWrite);
    const out = pick("output_tokens", previous?.output);
    if (input === null || cacheRead === null || cacheWrite === null || out === null) { this.countsInvalid = true; return; }
    if (!anthropicPriceKnown(usage)) this.priceUnknown = true;
    this.counts = this.kept({ input, cacheRead, cacheWrite, output: out, reportedCostUsd: null, priceKnown: true });
  }

  private gemini(usage: unknown): void {
    if (!isObject(usage)) { this.countsInvalid = true; return; }
    const prompt = optional(usage["promptTokenCount"]);
    const cached = optional(usage["cachedContentTokenCount"]);
    const candidates = optional(usage["candidatesTokenCount"]);
    const thoughts = optional(usage["thoughtsTokenCount"]);
    // The prompt of a tool call the endpoint ran itself: billed as input.
    const toolUse = optional(usage["toolUsePromptTokenCount"]);
    const total = usage["totalTokenCount"];
    if (prompt === null || cached === null || candidates === null || thoughts === null || toolUse === null || cached > prompt ||
      (total !== undefined && total !== null && !isCount(total))) {
      this.countsInvalid = true;
      return;
    }
    // A total the parts do not add up to names tokens in a field the meter
    // does not read: the usage then has no table price.
    if (isCount(total) && total !== prompt + toolUse + candidates + thoughts) this.unreconciled = true;
    this.counts = this.kept({ input: prompt - cached + toolUse, cacheRead: cached, cacheWrite: 0, output: candidates + thoughts, reportedCostUsd: null, priceKnown: true });
  }
}

/** Whether a stream event is the last one of its response: OpenAI
 * Responses `response.completed`, `response.failed` or
 * `response.incomplete`; Anthropic `message_stop`. Gemini's last chunk
 * is recognized by the reading instead (ResponseReading.geminiSettled),
 * and chat completions end with the `[DONE]` sentinel. */
export function isTerminalEvent(value: unknown): boolean {
  const type = (value as { type?: unknown } | null)?.type;
  return type === "response.completed" || type === "response.failed" || type === "response.incomplete" || type === "message_stop";
}

/**
 * Reads one response body into a reading. `complete` is false when the
 * body ended early, exceeded the bound, or did not parse: its usage is
 * then not a full report. An event stream is complete only with its
 * wire's terminal event and without an error event (see the file
 * comment); a whole body is complete when it parses and is not an error
 * body.
 *
 * `unreadable` is true when the meter could not take the body's content
 * at all: the read failed, the body passed the bound, or a body that
 * starts as JSON did not parse (it was cut). A body in another form, such
 * as a gateway's HTML or plain-text error page, is readable and states no
 * usage. The reader of an error response needs the difference
 * (error-body.ts): the first may hide a charge, the second does not.
 */
export async function readResponse(
  contentType: string | null,
  body: ReadableStream<Uint8Array> | null,
  /** Called with each parsed event of an event stream, as it arrives. */
  onStreamValue?: (value: unknown) => void
): Promise<{ reading: ResponseReading; complete: boolean; unreadable: boolean; cut?: boolean }> {
  const reading = new ResponseReading();
  // No body is no report: a successful model response without one cannot be priced.
  if (body === null) return { reading, complete: false, unreadable: false };
  try {
    let stream = (contentType ?? "").toLowerCase().includes("text/event-stream");
    // A response without a content type is judged by its first bytes: the
    // ChatGPT backend streams events without naming the type (seen live on
    // 2026-12-09 with Codex), and reading such a stream as one JSON body
    // would wait for an end that never comes.
    if (!stream && (contentType ?? "").trim() === "") {
      const sniffed = await sniffEventStream(body);
      stream = sniffed.stream;
      body = sniffed.body;
    }
    if (stream) {
      // The stream's own last event ends the reading. A client that has
      // its answer closes its side, and an upstream that keeps the
      // connection open would leave this copy unread forever (seen live on
      // 2026-12-09 with Codex on the ChatGPT backend).
      for await (const event of readSse(body)) {
        if (event.event === "error") reading.fail();
        if (event.data === null) continue;
        if (event.data.trim() === "[DONE]") { reading.done(); break; }
        if (event.data.trim() === "") continue;
        let value: unknown;
        // A data event that does not parse may be the one that carried the
        // final usage: the counters read so far are not a full report.
        try { value = JSON.parse(event.data); } catch { reading.fail(); continue; }
        reading.observe(value);
        try { onStreamValue?.(value); } catch { /* a reader's failure is not the response's */ }
        // Gemini's last chunk has no event type; the reading knows it.
        if (isTerminalEvent(value) || reading.geminiSettled) break;
      }
      // `cut`: the event stream ended without its terminal event or an error event.
      return { reading, complete: reading.terminated, unreadable: false, cut: !reading.closed };
    }
    const parts: Uint8Array[] = [];
    let bytes = 0;
    const reader = body.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > MAX_METERED_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { reading, complete: false, unreadable: true };
      }
      parts.push(next.value);
    }
    const text = Buffer.concat(parts).toString("utf8");
    let value: unknown;
    try { value = JSON.parse(text); } catch {
      // Ollama streams one JSON object per line; the last states `done` and the counts.
      const lines = readLines(text);
      if (lines === null) return { reading, complete: false, unreadable: /^\s*[{[]/.test(text) };
      for (const line of lines) reading.observe(line);
      return { reading, complete: reading.terminated, unreadable: false, cut: !reading.closed };
    }
    reading.observe(value);
    return { reading, complete: !reading.errored, unreadable: false };
  } catch {
    return { reading, complete: false, unreadable: true };
  }
}
