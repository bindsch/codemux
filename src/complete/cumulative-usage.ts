/**
 * Usage counters within one response are cumulative: a stream may state
 * usage on several events, and each statement covers the response so far.
 * A later statement that is smaller than an earlier one is therefore not a
 * correction. It is a malformed or hostile report, and taking it would
 * undercharge the response (a stream that reports 1,000,000 tokens and
 * then 1 would settle as 1). Every usage reader keeps the largest value
 * each counter reached: the provider meter (provider-meter/wire.ts) and
 * `codemux complete`, on the OpenAI shapes (response-accounting.ts) and on
 * a translated Anthropic stream (anthropic-response.ts).
 *
 * The counters kept are the ones the wires state: the whole prompt
 * (uncached input, cache reads and cache writes together), the cache
 * reads, the cache writes, and the output. The uncached input is derived
 * from them, so a later event that moves tokens from uncached to cached
 * (same prompt, larger cache count) is still read as the wire states it.
 */
import type { PricedTokens } from "./prices.js";

/** The largest of two reported charges; null only when neither was reported. */
export function maxCharge(previous: number | null, next: number | null): number | null {
  if (previous === null) return next;
  return next === null ? previous : Math.max(previous, next);
}

/** The counts of one response after another usage statement: per
 * cumulative counter, the larger of the value held and the value stated. */
export function maxTokens(previous: PricedTokens | null, next: PricedTokens): PricedTokens {
  if (previous === null) return { input: next.input, cacheRead: next.cacheRead, cacheWrite: next.cacheWrite, output: next.output };
  const cacheRead = Math.max(previous.cacheRead, next.cacheRead);
  const cacheWrite = Math.max(previous.cacheWrite, next.cacheWrite);
  // The whole prompt never shrinks, and it holds at least its cached parts.
  const prompt = Math.max(previous.input + previous.cacheRead + previous.cacheWrite,
    next.input + next.cacheRead + next.cacheWrite, cacheRead + cacheWrite);
  const output = Math.max(previous.output, next.output);
  // A whole prompt outside the safe-integer range is not exact, and the
  // difference below would be a number no event stated: each counter then
  // keeps its own largest value.
  if (!Number.isSafeInteger(prompt)) return { input: Math.max(previous.input, next.input), cacheRead, cacheWrite, output };
  return { input: prompt - cacheRead - cacheWrite, cacheRead, cacheWrite, output };
}
