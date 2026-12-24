/** Capture billing evidence before interpreting success or failure. */
import { maxCharge, maxTokens } from "./cumulative-usage.js";
import type { Settlement } from "./governor.js";
import type { UpstreamConfig } from "./provider.js";
import { hasNativeToolCharge, usageFromAnthropic, usageFromOpenAI, type CompletionUsage } from "./usage.js";

type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function tierPriced(tier: unknown): boolean {
  return tier === undefined || tier === null || tier === "default" || tier === "flex";
}

export class ResponseAccounting {
  usage: CompletionUsage | null = null;
  servedModel: string | null = null;
  private priceKnown = true;
  private countsComplete = false;
  private fieldsValid = true;
  /** The latest usage event carried the provider's charge. A charge is the
   * whole cost by itself; token counts are not needed to keep a budget. */
  private chargeFinal = false;

  constructor(private readonly upstream: UpstreamConfig) {}

  observe(value: Json): void {
    if (this.upstream.wire === "anthropic" && Array.isArray(value["content"]) && value["content"].some(hasNativeToolCharge)) {
      this.priceKnown = false;
    }
    if (value["model"] !== undefined && value["model"] !== null) {
      const model = typeof value["model"] === "string" ? value["model"] : "";
      if (this.servedModel !== null && this.servedModel !== model) this.priceKnown = false;
      this.servedModel = model;
    }
    // An earlier premium tier cannot be erased by a later usage-only event.
    if (this.upstream.provider === "openai" && !tierPriced(value["service_tier"])) this.priceKnown = false;
    if (!isObject(value["usage"])) {
      // Null/absent usage is normal on content chunks. Supplied malformed
      // evidence makes earlier counts unsafe to price, even after recovery.
      if (value["usage"] !== undefined && value["usage"] !== null) {
        this.priceKnown = false;
        this.fieldsValid = false;
      }
      return;
    }
    const next = this.upstream.wire === "anthropic"
      ? usageFromAnthropic(value["usage"]) : usageFromOpenAI(value["usage"]);
    if (next?.priceKnown === false) this.priceKnown = false;
    if (next?.fieldsValid === false) this.fieldsValid = false;
    this.chargeFinal = next !== null && next.reportedCostUsd !== null;
    if (next === null) this.countsComplete = false;
    else {
      // Counts are cumulative. A charge-only event must retain earlier counts,
      // and a count-only event must not discard an already reported charge.
      // Within one response no counter and no charge goes down: a later,
      // smaller statement keeps the larger one (cumulative-usage.ts). A side
      // an event leaves out reads as zero, so the earlier value stands.
      const previous = this.usage;
      const merged = {
        ...next,
        ...(next.inputKnown === false && previous !== null ? {
          input: previous.input, cacheRead: previous.cacheRead, cacheWrite: previous.cacheWrite, inputKnown: previous.inputKnown,
        } : {}),
        ...(next.outputKnown === false && previous !== null ? { output: previous.output, outputKnown: previous.outputKnown } : {}),
      };
      this.usage = { ...merged, ...maxTokens(previous, merged), reportedCostUsd: maxCharge(previous?.reportedCostUsd ?? null, next.reportedCostUsd) };
      // Judged on the merged counts: a last event with the charge alone
      // leaves the earlier complete counts complete.
      this.countsComplete = this.usage.inputKnown !== false && this.usage.outputKnown !== false;
      if (previous?.reportedCostUsd !== null && previous?.reportedCostUsd !== undefined && next.reportedCostUsd === null) {
        this.countsComplete = false;
      }
    }
  }

  settlement(finish: string, completed = true, billable = true): Settlement {
    return {
      usage: this.usage, servedModel: this.servedModel, finish, billable,
      priceKnown: this.priceKnown,
      costKnown: completed && this.fieldsValid &&
        (this.chargeFinal || (this.countsComplete && this.priceKnown)),
    };
  }
}
