// How long one `codemux` launch can spend on probes before the harness is
// spawned, which is when the launch's own `--timeout` starts. A caller that
// bounds a whole `codemux` child adds this to the child's `--timeout`: the
// live gate for a row (scripts/live-gate/outer-allowance.ts) and the session
// check for each `codemux session` child it starts
// (src/hermetic-session-canary-driver.ts). A bound without it stops a child
// whose probes were slow before the child can report its own result, for
// example the exit 75 of a version probe that timed out twice.
import { SCODE_VERSION_TIMEOUT_MS } from "../cli-runtime/scode.js";
import { versionGateAllowanceWith } from "../harness-compatibility.js";
import type { BoundsReader } from "../throttle.js";
import type { AgentId } from "../types.js";
import { SCODE_LAUNCH_PROBES } from "./scode-floor.js";

/**
 * The probes of one launch, in milliseconds, with other bounds of the
 * caller's own, all scaled by the one `bounds` call that
 * versionGateAllowanceWith makes, so by one reading of the throttle factor.
 *
 * - The harness version probe and its one retry under three times the
 *   bound (versionGateAllowanceMs, src/harness-compatibility.ts).
 * - For a sandboxed launch, SCODE_LAUNCH_PROBES scode probes, each under
 *   the scode probe bound (src/launch/scode-floor.ts names the call sites).
 *
 * `others` come back scaled, in the order given.
 */
export const launchProbeAllowanceWith = <T extends readonly number[]>(
  agent: AgentId, sandboxed: boolean, bounds: BoundsReader, ...others: T
): { probesMs: number; others: { [K in keyof T]: number } } => {
  const { versionGateMs, others: [scodeBoundMs, ...rest] } = versionGateAllowanceWith(agent, bounds, SCODE_VERSION_TIMEOUT_MS, ...others);
  return { probesMs: versionGateMs + (sandboxed ? scodeBoundMs * SCODE_LAUNCH_PROBES : 0), others: rest as never };
};
