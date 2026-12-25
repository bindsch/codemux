/**
 * The live gate's own bound on one row: how long the gate lets a
 * `codemux` child run before it stops the child itself.
 *
 * The child's `--timeout` starts when the harness is spawned. Before that,
 * every launch runs two kinds of probe, and a row's allowance covers both:
 *
 * - The launch gate reads the harness version (src/run-command.ts). That
 *   read takes up to the version bound, and when it does not finish it is
 *   retried once under three times the bound (src/harness-compatibility.ts).
 * - Every gate row is sandboxed, and a sandboxed launch asks scode for its
 *   version three times and for its help text up to twice, each under the
 *   scode probe bound (SCODE_LAUNCH_PROBES in src/launch/scode-floor.ts
 *   names the call sites).
 *
 * So the allowance is, per launch, the child's `--timeout`, the harness
 * version probes and the scode probes, plus one grace. Without the probes'
 * share, a child whose probes were slow was stopped by the gate before its
 * own `--timeout` ended, and the row showed a gate timeout instead of the
 * harness's result.
 */
import { SCODE_VERSION_TIMEOUT_MS } from "../../src/cli-runtime/scode.js";
import { versionGateAllowanceWith } from "../../src/harness-compatibility.js";
import { SCODE_LAUNCH_PROBES } from "../../src/launch/scode-floor.js";
import { internalBoundsMs, type BoundsReader } from "../../src/throttle.js";
import type { AgentId } from "../../src/types.js";

export const OUTER_TIMEOUT_GRACE_SECONDS = 30;

/** The gate's bound in seconds on a row of `launches` sequential launches,
 * each with `timeoutSeconds` as its `--timeout`. The grace, the harness
 * version bound and the scode probe bound are scaled by one `bounds` call
 * (inside versionGateAllowanceWith), so by one reading of the throttle factor. */
export function outerAllowanceSeconds(
  agent: AgentId,
  timeoutSeconds: number,
  launches = 1,
  bounds: BoundsReader = internalBoundsMs
): number {
  const { versionGateMs, others: [graceMs, scodeBoundMs] } =
    versionGateAllowanceWith(agent, bounds, OUTER_TIMEOUT_GRACE_SECONDS * 1_000, SCODE_VERSION_TIMEOUT_MS);
  const probesSeconds = Math.ceil((versionGateMs + scodeBoundMs * SCODE_LAUNCH_PROBES) / 1_000);
  return launches * (timeoutSeconds + probesSeconds) + Math.ceil(graceMs / 1_000);
}
