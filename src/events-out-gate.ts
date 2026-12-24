// `--events-out` on a harness with no live proof (src/unproven-carriers.ts):
// the launch is refused, or, when the launch asks to try it, announced.
import { refusedAsUnproven, isUnproven, UNPROVEN_HINT, unprovenNotice } from "./unproven-carriers.js";
import type { AgentId } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** Refuses `--events-out` on a harness whose recorder has no live run; returns the notice of a tried launch, or null. */
export function eventsOutProofNotice(agent: AgentId, environment: NodeJS.ProcessEnv = process.env): string | null {
  if (refusedAsUnproven("run.events-out", agent, environment)) {
    throw new UsageRefusalError(`--events-out is not supported for ${agent}: ${UNPROVEN_HINT}`);
  }
  return isUnproven("run.events-out", agent) ? unprovenNotice("run.events-out", agent) : null;
}
