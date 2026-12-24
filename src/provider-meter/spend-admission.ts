/**
 * The spend limit's admission of requests that are in flight together.
 *
 * A response is charged when it ends, so the charged sum alone says
 * nothing about requests that are still open. Under a spend limit each
 * forwarded model request therefore holds a reservation until it settles,
 * and a new request is sent only while the charged spend plus the
 * reservations of the requests in flight is below the limit. A request
 * that cannot be sent yet waits; it is not refused. It goes on when enough
 * requests have settled, and is refused like any other once the limit is
 * reached.
 *
 * The reservation of a request, in this order:
 *
 * 1. its prompt estimate and its output-token limit at the price of the
 *    model it names, when the request states a limit and the model has a
 *    price (the operator's, else codemux's table);
 * 2. else the largest charge of this run so far;
 * 3. else unknown: while a request with an unknown reservation is in
 *    flight nothing else is sent, so requests go one at a time until the
 *    first charge is known.
 *
 * A request's own reservation is not part of its own admission: with
 * nothing else in flight a request is sent whenever the limit is not
 * reached, as before. So the limit stays soft by one request: the total
 * can pass it by the charge of the last request admitted, when every
 * reservation covers its request's charge. A reservation can be too low:
 * the prompt is estimated from the body's bytes, the largest charge so far
 * says nothing certain about a larger later request, and an endpoint may
 * report a cost above the price codemux knows. The total can then pass the
 * limit by those differences too, over the requests in flight together.
 */
import { estimateCost, isSnapshotOf, type ModelPrice } from "../complete/prices.js";
import { estimatedPromptTokens, type MeterPolicy, type MeterWire } from "./policy.js";

type Json = Record<string, unknown>;

/** The price of one response. The served model's price when it has one.
 * A served name without a price that is a dated snapshot of the
 * requested alias (`gpt-4o` served as `gpt-4o-2024-08-06`) is billed as
 * the alias, so the requested model's price applies. Any other served
 * name without a price is a model the request did not ask for and
 * codemux cannot price: null, which stops the run `budget-unpriced`.
 * With no served name at all the requested model prices the response;
 * a response that named conflicting models never reaches this. */
export function responsePrice(policy: MeterPolicy, served: string | null, requested: string | null): ModelPrice | null {
  const price = (policy.budget?.price ?? policy.price)!;
  if (served === null) return price(requested);
  return price(served) ?? (requested !== null && isSnapshotOf(served, requested) ? price(requested) : null);
}

const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** The output-token limit a request states on its wire, or null. */
export function statedOutputLimit(wire: MeterWire, body: Json): number | null {
  if (wire === "openai-responses") return count(body["max_output_tokens"]);
  if (wire === "anthropic") return count(body["max_tokens"]);
  if (wire === "gemini" || wire === "ollama") {
    const config = body[wire === "gemini" ? "generationConfig" : "options"];
    return typeof config === "object" && config !== null && !Array.isArray(config) ? count((config as Json)[wire === "gemini" ? "maxOutputTokens" : "num_predict"]) : null;
  }
  // Chat: the smaller of the two fields a request may name.
  const limits = [count(body["max_completion_tokens"]), count(body["max_tokens"])].filter((limit): limit is number => limit !== null);
  return limits.length === 0 ? null : Math.min(...limits);
}

/** The reservation of one request under the policy's spend limit: its
 * estimated prompt, as plain input or as cache writes, whichever costs
 * more, and its whole output limit. Null when the request states no
 * limit or its model has no price. The request is read now; the price is
 * asked for when the returned function is called, which is when another
 * request arrives while this one is in flight. */
export function requestReservation(policy: MeterPolicy, wire: MeterWire, body: Json, requested: string | null, bodyBytes: number, bytesPerToken: number): () => number | null {
  const output = statedOutputLimit(wire, body);
  const prompt = estimatedPromptTokens(bodyBytes, bytesPerToken);
  return () => {
    const price = output === null ? null : policy.budget?.price(requested) ?? null;
    if (price === null || output === null) return null;
    const reserved = Math.max(estimateCost({ input: prompt, cacheRead: 0, cacheWrite: 0, output }, price),
      estimateCost({ input: 0, cacheRead: 0, cacheWrite: prompt, output }, price));
    return Number.isFinite(reserved) ? reserved : null;
  };
}

/** The reservations of the requests in flight, and the requests waiting for room. */
export class SpendReservations {
  private readonly held = new Map<object, (() => number | null) | number | null>();
  private largest: number | null = null;
  private readonly waiting = new Set<() => void>();

  /** Whether one more request may be sent now. */
  admits(spentUsd: number, limitUsd: number): boolean {
    let committed = spentUsd;
    for (const [request, held] of this.held) {
      // Priced on first use, once.
      const stated = typeof held === "function" ? held() : held;
      if (typeof held === "function") this.held.set(request, stated);
      const reserved = stated ?? this.largest;
      if (reserved === null) return false;
      committed += reserved;
    }
    return this.held.size === 0 || committed < limitUsd;
  }

  /** A request was sent: it holds what `reserved` gives until it settles. */
  hold(request: object, reserved: () => number | null): void { this.held.set(request, reserved); }

  /** A request settled with `chargeUsd`, null when nothing was charged. Waiting requests check again. */
  release(request: object, chargeUsd: number | null): void {
    if (chargeUsd !== null && (this.largest === null || chargeUsd > this.largest)) this.largest = chargeUsd;
    if (this.held.delete(request)) this.wake();
  }

  /** Lets every waiting request check again: after a release, and at the end of the run. */
  wake(): void {
    for (const resume of [...this.waiting]) resume();
  }

  /** Resolves at the next wake, or when `signal` aborts. */
  changed(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const resume = (): void => { this.waiting.delete(resume); signal.removeEventListener("abort", resume); resolve(); };
      this.waiting.add(resume);
      signal.addEventListener("abort", resume, { once: true });
    });
  }
}
