/** Review 21: the Anthropic stream translator of `codemux complete` took
 * the last usage count of a message, so a stream that reported 100 output
 * tokens and then 2 settled as 2, complete, with a known price. The
 * counters of one message are cumulative: the translator keeps the largest
 * value each reached (src/complete/cumulative-usage.ts). */
import { expect, test } from "bun:test";
import { AnthropicStreamTranslator } from "../src/complete/anthropic-response.js";
import { maxTokens } from "../src/complete/cumulative-usage.js";

type Json = Record<string, unknown>;
const start = (usage: Json): Json => ({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-x", content: [], usage } });
const delta = (usage: Json, stop: string | null = null): Json => ({ type: "message_delta", delta: { stop_reason: stop }, usage });

function fold(events: Json[]): AnthropicStreamTranslator {
  const translator = new AnthropicStreamTranslator(1, true);
  for (const event of events) translator.translate(event);
  return translator;
}

test("a later, smaller output count does not lower the one already read", () => {
  const translator = fold([
    start({ input_tokens: 10, output_tokens: 1 }),
    delta({ output_tokens: 100 }),
    delta({ output_tokens: 2 }, "end_turn"),
    { type: "message_stop" },
  ]);
  expect(translator.usage).toMatchObject({ input: 10, cacheRead: 0, cacheWrite: 0, output: 100 });
  expect(translator.complete).toBe(true);
  // The usage chunk the client gets carries the same counts.
  const last = fold([start({ input_tokens: 10, output_tokens: 1 }), delta({ output_tokens: 100 }), delta({ output_tokens: 2 }, "end_turn")])
    .translate({ type: "message_stop" }).at(-1)!;
  expect(last["usage"]).toMatchObject({ prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 });
});

test("no input-side counter goes down either, and a count moved from uncached to cached is read as stated", () => {
  const lowered = fold([
    start({ input_tokens: 1000, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, output_tokens: 1 }),
    delta({ input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 }, "end_turn"),
    { type: "message_stop" },
  ]);
  expect(lowered.usage).toMatchObject({ input: 1000, cacheRead: 200, cacheWrite: 50, output: 5 });
  // Same whole prompt, larger cache count: the uncached part is what remains.
  const moved = fold([
    start({ input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 1 }),
    delta({ input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, "end_turn"),
    { type: "message_stop" },
  ]);
  expect(moved.usage).toMatchObject({ input: 10, cacheRead: 90, cacheWrite: 0, output: 5 });
});

test("growing counts are read as before", () => {
  const translator = fold([
    start({ input_tokens: 10, output_tokens: 1 }),
    delta({ output_tokens: 7 }),
    delta({ output_tokens: 42 }, "end_turn"),
    { type: "message_stop" },
  ]);
  expect(translator.usage).toMatchObject({ input: 10, output: 42 });
  expect(translator.complete).toBe(true);
  expect(translator.priceKnown).toBe(true);
});

test("a whole prompt outside the safe-integer range keeps each counter as stated, never a rounded difference", () => {
  const huge = { input: Number.MAX_SAFE_INTEGER, cacheRead: 200, cacheWrite: 0, output: 5 };
  expect(maxTokens({ input: 1000, cacheRead: 200, cacheWrite: 0, output: 1 }, huge)).toEqual(huge);
  const translator = fold([
    start({ input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 1 }),
    delta({ input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 200, output_tokens: 5 }, "end_turn"),
    { type: "message_stop" },
  ]);
  expect(translator.usage).toMatchObject(huge);
  expect(translator.priceKnown).toBe(false);
});
