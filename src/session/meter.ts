// What a session's provider meter (session-meter.ts) reads from the model
// responses of a session on a provider override, for the agents whose
// driver does not name it while a turn runs:
//
// - `usage` events: one per model response, with that response's token
//   counts, when the response ends.
// - `assistant_delta` events: the text of a streamed model response, piece
//   by piece, as the endpoint sends it. Only a request that offers the
//   model tools counts: a harness also sends requests of its own beside the
//   conversation (Goose and OpenCode ask for a session title), which offer
//   none, and their text is no part of the answer. A `--tools none`
//   session offers no tools on any request, so it gets no deltas this way.
//
// The session has one meter. It opens for a spend limit or a token cap as
// before, and now also for these events alone; it listens only when the
// harness can reach loopback, and only on an override with a base URL.
import type { MeterPolicy } from "../provider-meter/policy.js";
import type { MeterUsage } from "../provider-meter/wire.js";
import { emptyUsage } from "../result-envelope/common.js";
import type { AgentId, ResultUsageBlock } from "../types.js";

/** What a session's meter adds for an agent. Agents whose driver already
 * emits the events are absent: a second source would report each twice. */
export const SESSION_METER_STREAMS: Partial<Record<AgentId, { usage: boolean; deltas: boolean }>> = {
  // Aider runs with --no-stream (its analytics name output tokens only then), so no response is streamed.
  aider: { usage: true, deltas: false },
  cline: { usage: true, deltas: false },
  droid: { usage: true, deltas: true },
  gemini: { usage: true, deltas: false },
  goose: { usage: true, deltas: true },
  kimi: { usage: true, deltas: true },
  opencode: { usage: false, deltas: true },
  // OpenHands 1.16 sends its model requests without `stream`.
  openhands: { usage: true, deltas: false },
  qwen: { usage: true, deltas: true },
};

export interface SessionMeterEvents {
  usage(usage: ResultUsageBlock): void;
  delta(text: string): void;
}
/** The part of the session's meter the overlay uses. */
export interface SessionStreamSource {
  streams?: { usage: boolean; deltas: boolean } | undefined;
  /** Where the meter sends its events; set once the session's overlay exists. */
  attach?(events: SessionMeterEvents | null): void;
}

/** One response's counts in the session's usage shape. Input excludes
 * cache-served tokens, as everywhere (docs/session-protocol.md). */
export function meterUsageBlock(usage: MeterUsage): ResultUsageBlock {
  const cached = usage.cacheRead + usage.cacheWrite;
  const total = usage.input + cached + usage.output;
  return { ...emptyUsage(), input_tokens: usage.input, output_tokens: usage.output, cached_input_tokens: cached,
    total_tokens: Number.isSafeInteger(total) ? total : null };
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The answer text one stream event of a model response carries, on the
 * four wires the meter reads; null for every other event (reasoning,
 * tool-call arguments, usage, framing). */
export function streamedText(value: unknown): string | null {
  const event = record(value);
  if (event === null) return null;
  // OpenAI Responses.
  if (event["type"] === "response.output_text.delta") return typeof event["delta"] === "string" ? event["delta"] : null;
  // Anthropic Messages.
  if (event["type"] === "content_block_delta") {
    const delta = record(event["delta"]);
    return delta?.["type"] === "text_delta" && typeof delta["text"] === "string" ? delta["text"] : null;
  }
  // OpenAI chat completions: only a chunk, never a whole completion.
  if (Array.isArray(event["choices"])) {
    const delta = record(record(event["choices"][0])?.["delta"]);
    return typeof delta?.["content"] === "string" ? delta["content"] : null;
  }
  // Gemini: the visible parts of the first candidate.
  if (Array.isArray(event["candidates"])) {
    const parts = record(record(event["candidates"][0])?.["content"])?.["parts"];
    if (!Array.isArray(parts)) return null;
    const text = parts.map((part) => { const item = record(part); return item !== null && item["thought"] !== true && typeof item["text"] === "string" ? item["text"] : ""; }).join("");
    return text;
  }
  return null;
}

/** Whether a model request's body offers the model at least one tool. */
export function offersTools(request: unknown): boolean {
  const tools = record(request)?.["tools"];
  return Array.isArray(tools) && tools.length > 0;
}

/** The hooks that turn one session's model responses into events, and the
 * place the overlay attaches to. Null when the agent's driver already
 * emits both, or nothing is left to read (`--tools none` on an agent
 * listed for deltas only). */
export function sessionStreamReader(agent: AgentId, toolsNone: boolean): { streams: { usage: boolean; deltas: boolean }; hooks: Pick<MeterPolicy, "onStreamValue" | "onSettled">; attach(events: SessionMeterEvents | null): void } | null {
  const listed = SESSION_METER_STREAMS[agent];
  if (listed === undefined) return null;
  const streams = { usage: listed.usage, deltas: listed.deltas && !toolsNone };
  if (!streams.usage && !streams.deltas) return null;
  let events: SessionMeterEvents | null = null;
  return {
    streams,
    attach: (sink) => { events = sink; },
    hooks: {
      ...(streams.deltas ? { onStreamValue: (value: unknown, request: unknown) => {
        const text = offersTools(request) ? streamedText(value) : null;
        if (text !== null && text !== "") events?.delta(text);
      } } : {}),
      ...(streams.usage ? { onSettled: (settled: { usage: MeterUsage | null }) => { if (settled.usage !== null) events?.usage(meterUsageBlock(settled.usage)); } } : {}),
    },
  };
}
