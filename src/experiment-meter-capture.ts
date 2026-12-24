/**
 * Provider requests of an experiment run, read through the provider meter.
 *
 * Some harnesses keep no log of the request they send to the model, or
 * log it changed (OpenHands' logger removes the final tools). On a
 * provider override codemux already has a loopback forwarder between the
 * harness and the endpoint (src/provider-meter/proxy.ts). An experiment
 * run of such a harness owns one meter with a reader attached: every
 * chat-completions request is kept as it was sent upstream, with the
 * response the endpoint gave, so the tool inventory, the schemas, and the
 * tool results are the ones the model received.
 *
 * Only the OpenAI chat wire is read. A streamed response is folded into
 * the one message it spells.
 */
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { JsonObject } from "./experiment-server.js";
import { ProviderMeter } from "./provider-meter/proxy.js";
import type { MeterExchange } from "./provider-meter/policy.js";
import { closeMeterRoute, openMeterRoute } from "./provider-meter/route.js";
import type { AgentId } from "./types.js";

export interface CapturedExchange {
  /** Seconds since the epoch when the request was forwarded. */
  t: number;
  request: JsonObject;
  /** The endpoint's HTTP status. */
  status: number;
  /** The settled response: `{ id, model, choices: [{ message, finish_reason }] }`, or null. */
  response: JsonObject | null;
  /** The HTTP outcome when no response settled: the body's content type, or null for a refused or failed request. */
  unsettled?: { contentType: string | null; bytes: number | null; head: string | null };
}

export interface CapturedCall { id: string; name: string; input: unknown }

const MAX_EXCHANGES = 2048;
/** How long exchanges() waits for responses that are still being read. A
 * streamed response is read up to its `[DONE]` line (proxy.ts); this bound
 * covers an endpoint that sends neither that line nor the end of the body. */
export const CAPTURE_SETTLE_MS = 5_000;

/** Folds a chat-completions response body into its settled form. A
 * streamed body is a list of `data:` events whose deltas are joined; a
 * plain body is returned as parsed. Null when the body is neither, and
 * for a stream without its `[DONE]` line: a connection that ended early
 * may have dropped content, tool calls or the finish reason. Null also
 * for a stream that reports an error anywhere, as an `event: error` field
 * or as a data object with an `error` member: the provider ended the
 * request with an error, so the choices before it are not a response. */
export function settledChatResponse(text: string, contentType: string | null): JsonObject | null {
  if (!(contentType ?? "").toLowerCase().includes("text/event-stream") && !text.trimStart().startsWith("data:")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : null;
    } catch { return null; }
  }
  let id: unknown, model: unknown, finish: unknown = null, content = "", role: unknown = "assistant", sawChoice = false, done = false;
  const calls = new Map<number, { id?: string; type?: string; name: string; arguments: string }>();
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (/^event:\s*error\s*$/.test(line)) return null;
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    // The lines after `[DONE]` are still read for an error.
    if (data === "[DONE]") { done = true; continue; }
    if (data === "") continue;
    let event: JsonObject;
    try { event = JSON.parse(data) as JsonObject; } catch { return null; }
    if (event === null || typeof event !== "object") return null;
    if (event.error !== undefined && event.error !== null) return null;
    if (done) continue;
    id ??= event.id;
    model ??= event.model;
    // The fold builds one choice. A stream with a second one (an event
    // with two choices, or a choice whose index is not 0) is not folded:
    // its other output or tool calls would be dropped, and the one-choice
    // check of the evidence would then pass (review 25).
    if (Array.isArray(event.choices) && event.choices.length > 1) return null;
    const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
    if (choice === undefined || choice === null) continue;
    if (choice.index !== undefined && choice.index !== null && choice.index !== 0) return null;
    sawChoice = true;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) finish = choice.finish_reason;
    const delta = choice.delta;
    if (delta === undefined || delta === null) continue;
    if (typeof delta.role === "string") role = delta.role;
    if (typeof delta.content === "string") content += delta.content;
    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      // A tool-call part that is not an object is a malformed stream: unsettled, like every other bad shape here.
      if (part === null || typeof part !== "object") return null;
      const index = typeof part.index === "number" ? part.index : calls.size;
      const call = calls.get(index) ?? { name: "", arguments: "" };
      if (typeof part.id === "string" && part.id !== "") call.id = part.id;
      if (typeof part.type === "string") call.type = part.type;
      if (typeof part.function?.name === "string") call.name += part.function.name;
      if (typeof part.function?.arguments === "string") call.arguments += part.function.arguments;
      calls.set(index, call);
    }
  }
  if (!sawChoice || !done) return null;
  const toolCalls = [...calls.entries()].sort((left, right) => left[0] - right[0]).map(([, call]) =>
    ({ id: call.id, type: call.type ?? "function", function: { name: call.name, arguments: call.arguments } }));
  return { id, model, choices: [{ finish_reason: finish,
    message: { role, content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) } }] };
}

/** The tool calls a settled response asks for, with parsed arguments. A
 * call without an id or with arguments that do not parse is left out:
 * the verifier refuses it later from the kept response. */
export function responseCalls(response: JsonObject | null): CapturedCall[] {
  const calls = response?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls)) return [];
  const out: CapturedCall[] = [];
  for (const call of calls) {
    if (typeof call?.id !== "string" || call.id === "" || typeof call.function?.name !== "string") continue;
    try { out.push({ id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments === "" ? "{}" : call.function.arguments) }); }
    catch { /* refused by the verifier */ }
  }
  return out;
}

export class ExperimentProviderCapture {
  private readonly meter: ProviderMeter;
  private readonly kept: CapturedExchange[] = [];
  /** Responses still being read, each with what to record if the wait ends first. */
  private readonly pending = new Map<Promise<void>, { entry: CapturedExchange; contentType: string | null }>();
  private overflow = false;
  private local: string | null = null;
  private closed = false;

  /** `routeKey` is the adapter's meter route key: while this capture is
   * open the adapter delivers the capture's URL in place of the override's. */
  constructor(private readonly agent: AgentId, private readonly routeKey: object, private readonly upstream: string,
    send?: (request: Request) => Promise<Response>, private readonly settleMs = CAPTURE_SETTLE_MS) {
    this.meter = new ProviderMeter(upstream, { observe: (exchange) => this.observe(exchange) }, send);
  }

  start(): string {
    this.local = this.meter.start();
    if (!openMeterRoute(this.routeKey, this.agent, { upstream: this.upstream, local: this.local })) {
      void this.meter.finish(0);
      throw new ExperimentFailure(Code.HarnessLogMissing, `${this.agent} already has a provider meter over this environment`);
    }
    return this.local;
  }

  private observe(exchange: MeterExchange): void {
    if (exchange.wire !== "openai-chat") return;
    if (this.kept.length >= MAX_EXCHANGES) { this.overflow = true; return; }
    const entry: CapturedExchange = { t: Date.now() / 1000, request: exchange.request as JsonObject, status: exchange.status, response: null };
    this.kept.push(entry);
    const read = exchange.response.then((text) => {
      // Given up by exchanges(): the evidence already handed out stays as it is.
      if (!this.pending.has(read)) return;
      entry.response = text === null ? null : settledChatResponse(text, exchange.contentType);
      if (entry.response === null) entry.unsettled = { contentType: exchange.contentType, bytes: text === null ? null : Buffer.byteLength(text), head: text === null ? null : text.slice(0, 2048) };
    }).finally(() => { this.pending.delete(read); });
    this.pending.set(read, { entry, contentType: exchange.contentType });
  }

  /** Every tool call the endpoint has asked for so far, in order. */
  calls(): CapturedCall[] {
    return this.kept.flatMap((exchange) => responseCalls(exchange.response));
  }

  /** The exchanges, once every kept response has been read or the wait
   * has reached its bound. A response still unread then is kept as
   * unsettled, which the verifier refuses: the run fails with a cause
   * and does not wait on the endpoint's connection. */
  async exchanges(): Promise<CapturedExchange[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([...this.pending.keys()]), new Promise((resolve) => { timer = setTimeout(resolve, this.settleMs); })]);
    clearTimeout(timer);
    for (const { entry, contentType } of this.pending.values()) entry.unsettled = { contentType, bytes: null, head: null };
    this.pending.clear();
    if (this.overflow) throw new ExperimentFailure(Code.HarnessLogMissing, `${this.agent} sent more provider requests than the capture keeps`);
    return this.kept.map((exchange) => ({ ...exchange }));
  }

  /** The exchanges as read so far, without waiting. */
  snapshot(): CapturedExchange[] { return this.kept.map((exchange) => ({ ...exchange })); }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.local !== null) closeMeterRoute(this.routeKey, this.agent, this.local);
    await this.meter.finish();
  }
}
