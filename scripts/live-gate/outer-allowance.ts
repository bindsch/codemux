/**
 * The live gate's own bound on one row: how long the gate lets a
 * `codemux` child run before it stops the child itself.
 *
 * The `--timeout` of `check` and `session` starts when the harness is spawned;
 * the one of `run` covers the whole command. Before the harness starts, every
 * launch runs two kinds of probe, and a row's allowance covers both:
 *
 * - The launch gate reads the harness version (src/run-command.ts). That
 *   read takes up to the version bound (src/harness-compatibility.ts).
 * - Every gate row is sandboxed, and a sandboxed launch asks a wrapper around
 *   scode for its version and its help text up to twice each, under the
 *   scode probe bound (SCODE_LAUNCH_PROBES in src/launch/scode-floor.ts
 *   names the call sites).
 *
 * So the allowance is, per launch, the child's `--timeout`, the harness
 * version probes and the scode probes, plus one grace. Without the probes'
 * share, a child whose probes were slow was stopped by the gate before its
 * own `--timeout` ended, and the row showed a gate timeout instead of the
 * harness's result.
 */
import { launchProbeAllowanceMs } from "../../src/launch/probe-allowance.js";
import type { AgentId } from "../../src/types.js";

export const OUTER_TIMEOUT_GRACE_SECONDS = 30;

/** The gate's bound in seconds on a row of `launches` sequential launches,
 * each with `timeoutSeconds` as its `--timeout`. */
export function outerAllowanceSeconds(agent: AgentId, timeoutSeconds: number, launches = 1): number {
  const probesSeconds = Math.ceil(launchProbeAllowanceMs(agent, true) / 1_000);
  return launches * (timeoutSeconds + probesSeconds) + OUTER_TIMEOUT_GRACE_SECONDS;
}
