/**
 * The live gate's own bound on one row: how long the gate lets a
 * `codemux` child run before it stops the child itself.
 *
 * The child's `--timeout` starts when the harness is spawned. Before that,
 * every launch runs probes, and a row's allowance covers all of them:
 *
 * - The launch gate reads the harness version (src/run-command.ts). That
 *   read takes up to the version bound, and when it does not finish it is
 *   retried once under three times the bound (src/harness-compatibility.ts).
 * - Every gate row is sandboxed, and a sandboxed launch asks scode for its
 *   version three times and for its help text up to twice
 *   (src/launch/scode-floor.ts names the call sites). A help probe runs
 *   under the scode probe bound. A version probe runs under that bound and,
 *   after a timeout, once more under the longer wait
 *   (src/cli-runtime/scode-version-probe.ts).
 *
 * - An experiment row repeats the launch gate, the quota gate asks usagemux
 *   for the account's usage, and Aider and OpenHands launches can start the
 *   litellm helper (src/launch/probe-allowance.ts lists each).
 *
 * So the allowance is, per launch, the child's `--timeout` and its probes,
 * plus one grace. Without the probes'
 * share, a child whose probes were slow was stopped by the gate before its
 * own `--timeout` ended, and the row showed a gate timeout instead of the
 * harness's result.
 */
import { launchProbeAllowanceWith, type LaunchProbes } from "../../src/launch/probe-allowance.js";
import { internalBoundsMs, type BoundsReader } from "../../src/throttle.js";
import type { AgentId } from "../../src/types.js";

export const OUTER_TIMEOUT_GRACE_SECONDS = 30;

/** What the gate knows about a row's launches beyond the harness. */
export interface RowLaunches extends Omit<LaunchProbes, "sandboxed"> {
  /** The row's command passes the launch gate itself before it starts its
   * launches as children: `codemux check --session`. */
  ownGate?: boolean;
}

/** The gate's bound in seconds on a row of `launches` sequential launches,
 * each with `timeoutSeconds` as its `--timeout`. The grace and every probe
 * bound are scaled by one `bounds` call
 * (inside launchProbeAllowanceWith, src/launch/probe-allowance.ts, which the
 * session check shares), so by one reading of the throttle factor. */
export function outerAllowanceSeconds(
  agent: AgentId,
  timeoutSeconds: number,
  launches = 1,
  bounds: BoundsReader = internalBoundsMs,
  { ownGate = false, ...probes }: RowLaunches = {}
): number {
  const { probesMs, gateMs, others: [graceMs] } =
    launchProbeAllowanceWith(agent, { ...probes, sandboxed: true }, bounds, OUTER_TIMEOUT_GRACE_SECONDS * 1_000);
  const seconds = (ms: number): number => Math.ceil(ms / 1_000);
  return launches * (timeoutSeconds + seconds(probesMs)) + (ownGate ? seconds(gateMs) : 0) + seconds(graceMs);
}
