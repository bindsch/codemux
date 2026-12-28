// How long one `codemux` launch can spend on probes before the harness is
// spawned, which is when the launch's own `--timeout` starts. A caller that
// bounds a whole `codemux` child adds this to the child's `--timeout`: the
// live gate for a row (scripts/live-gate/outer-allowance.ts) and the session
// check for each `codemux session` child it starts
// (src/hermetic-session-canary-driver.ts). A bound without it stops a child
// whose probes were slow before the child can report its own result, for
// example the exit 75 of a version probe that timed out twice.
import { SCODE_VERSION_TIMEOUT_MS, SCODE_VERSION_TIMEOUTS_MS } from "../cli-runtime/scode.js";
import { DEFAULT_VERSION_PROBE_TIMEOUT_MS, VERSION_PROBE_RETRY_TIMEOUT_MS, versionGateAllowanceWith } from "../harness-compatibility.js";
import { LITELLM_HELPER_AGENTS, LITELLM_HELPER_TIMEOUT_MS } from "../own-route-litellm.js";
import { PROCESS_TABLE_TIMEOUT_MS } from "../process-table.js";
import type { BoundsReader } from "../throttle.js";
import type { AgentId } from "../types.js";
import { launchUsageQueryMs, USAGEMUX_SHUTDOWN_GRACE_MS, USAGEMUX_TEARDOWN_MS } from "../usage.js";
import { EXPERIMENT_VERSION_READ_AGENTS } from "./experiment-version.js";
import { SCODE_LAUNCH_HELP_PROBES, SCODE_LAUNCH_VERSION_PROBES } from "./scode-floor.js";

/** What decides which probes a launch runs. */
export interface LaunchProbes {
  sandboxed: boolean;
  /** An `--experiment-mcp` run (prepareExperimentRuns, src/launch/experiment-arms.ts). */
  experiment?: boolean;
  /** The quota gate's `quota.timeoutSeconds` for the agent; absent when the gate is off. */
  quotaSeconds?: number;
}

/**
 * The probes of one launch, in milliseconds, with other bounds of the
 * caller's own, all scaled by the one `bounds` call that
 * versionGateAllowanceWith makes, so by one reading of the throttle factor.
 *
 * - The harness version probe and its one retry under three times the
 *   bound (versionGateAllowanceMs, src/harness-compatibility.ts).
 * - For a sandboxed launch, the scode probes (src/launch/scode-floor.ts
 *   names the call sites). Each of the SCODE_LAUNCH_VERSION_PROBES
 *   `--version` probes can time out and run once more under the longer
 *   wait, so it counts every wait of SCODE_VERSION_TIMEOUTS_MS (30 s, then
 *   90 s). Each of the SCODE_LAUNCH_HELP_PROBES `--help` probes runs once
 *   under the scode probe bound. Unscaled that is 3 x 120 s + 2 x 30 s.
 * - For an experiment, the launch gate a second time: it checks the
 *   experiment's own version floor, and asks scode for its version first.
 *   A harness in EXPERIMENT_VERSION_READ_AGENTS has no contract; its
 *   version is read once there, with one retry (30 s, then 90 s).
 * - With the quota gate on, its usagemux query (launchUsageQueryMs).
 * - On Aider and OpenHands, the litellm helper that names the endpoint.
 *
 * `gateMs` is what the launch gate alone takes: the usage query, one
 * `scode --version` and the harness version. `codemux check --session`
 * passes that gate itself before it starts its first session.
 *
 * `others` come back scaled, in the order given.
 */
export const launchProbeAllowanceWith = <T extends readonly number[]>(
  agent: AgentId, launch: LaunchProbes, bounds: BoundsReader, ...others: T
): { probesMs: number; gateMs: number; others: { [K in keyof T]: number } } => {
  const { sandboxed, experiment = false, quotaSeconds } = launch;
  const { versionGateMs, others: scaled } = versionGateAllowanceWith(agent, bounds, ...others, LITELLM_HELPER_TIMEOUT_MS, DEFAULT_VERSION_PROBE_TIMEOUT_MS, VERSION_PROBE_RETRY_TIMEOUT_MS, (quotaSeconds ?? 0) * 1_000, USAGEMUX_SHUTDOWN_GRACE_MS, USAGEMUX_TEARDOWN_MS, PROCESS_TABLE_TIMEOUT_MS, SCODE_VERSION_TIMEOUT_MS, ...SCODE_VERSION_TIMEOUTS_MS);
  // The caller's own values come first; then the ones named above, in that order.
  const [litellmMs, readMs, readRetryMs, queryMs, graceMs, teardownMs, tableMs, helpMs, ...versionWaitsMs] =
    (scaled as readonly number[]).slice(others.length) as [number, number, number, number, number, number, number, number, ...number[]];
  const scodeVersionMs = sandboxed ? versionWaitsMs.reduce((sum, waitMs) => sum + waitMs, 0) : 0;
  const quotaMs = quotaSeconds === undefined ? 0 : launchUsageQueryMs(quotaSeconds, [queryMs, graceMs, teardownMs, tableMs]);
  const experimentMs = !experiment ? 0
    : scodeVersionMs + versionGateMs + (EXPERIMENT_VERSION_READ_AGENTS.includes(agent) ? readMs + readRetryMs : 0);
  return {
    probesMs: quotaMs + versionGateMs + SCODE_LAUNCH_VERSION_PROBES * scodeVersionMs +
      (sandboxed ? SCODE_LAUNCH_HELP_PROBES * helpMs : 0) + experimentMs + (LITELLM_HELPER_AGENTS.includes(agent) ? litellmMs : 0),
    gateMs: quotaMs + scodeVersionMs + versionGateMs,
    others: (scaled as readonly number[]).slice(0, others.length) as never,
  };
};
