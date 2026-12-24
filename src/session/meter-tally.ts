// The session meter's usage, summed per turn, for a driver whose wire
// names no usage for the turn (an ACP turn of Goose, Kimi or OpenHands on
// a provider override). The meter reports one model response at a time
// (meter.ts); the tally stands between the meter and the overlay, passes
// every event on unchanged, and keeps the sum since the last `take`.
import { emptyUsage } from "../result-envelope/common.js";
import type { ResultUsageBlock } from "../types.js";
import type { SessionMeterEvents, SessionStreamSource } from "./meter.js";
import { addUsage } from "./usage.js";

export interface MeterTally extends SessionStreamSource {
  /** The usage of the model responses since the last call, or null when none ended. */
  take(): ResultUsageBlock | null;
}

/** A tally in front of the meter, or null when the session has no meter that reads usage. */
export function tallyMeter(meter: SessionStreamSource | null | undefined): MeterTally | null {
  if (meter?.streams?.usage !== true || meter.attach === undefined) return null;
  let sum: ResultUsageBlock | null = null;
  return {
    streams: meter.streams,
    attach: (events: SessionMeterEvents | null) => {
      meter.attach!(events === null ? null : {
        delta: (text) => events.delta(text),
        usage: (usage) => { sum = addUsage(sum ?? emptyUsage(), usage); events.usage(usage); },
      });
    },
    take: () => { const taken = sum; sum = null; return taken; },
  };
}
