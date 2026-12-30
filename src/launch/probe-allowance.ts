// How long one `codemux` launch can spend on probes before the harness is
// spawned. `check` and `session` start their own `--timeout` then; the one of
// `run` covers the probes, so this is more than it needs. A caller that
// bounds a whole `codemux` child adds this to the child's `--timeout`: the
// live gate for a row (scripts/live-gate/outer-allowance.ts) and the session
// check for each `codemux session` child it starts
// (src/hermetic-session-canary-driver.ts). A bound without it stops a child
// whose probes were slow before the child can report its own result, for
// example the exit 75 of a version probe that timed out.
import { SCODE_VERSION_TIMEOUT_MS } from "../cli-runtime/scode.js";
import { versionGateAllowanceMs } from "../harness-compatibility.js";
import type { AgentId } from "../types.js";
import { SCODE_LAUNCH_PROBES } from "./scode-floor.js";

/**
 * The probes of one launch, in milliseconds.
 *
 * - The harness version probe under its bound
 *   (versionGateAllowanceMs, src/harness-compatibility.ts).
 * - For a sandboxed launch, SCODE_LAUNCH_PROBES scode probes, each under
 *   the scode probe bound (src/launch/scode-floor.ts names the call sites).
 */
export const launchProbeAllowanceMs = (agent: AgentId, sandboxed: boolean): number =>
  versionGateAllowanceMs(agent) + (sandboxed ? SCODE_VERSION_TIMEOUT_MS * SCODE_LAUNCH_PROBES : 0);
