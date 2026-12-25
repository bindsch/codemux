// The scode version check a sandboxed run makes before anything else
// starts: before the experiment MCP server, before a harness version
// probe, before the sandbox itself. The shared runner checks the same
// floor again at the spawn; this one exists so that a refusal comes first.
import { assertCompatibleScode, resolveScodeExecutableForEnv, scodeLaunchFloor, SCODE_MINIMUM_VERSION } from "../cli-runtime/scode.js";
import type { AgentId } from "../types.js";

/**
 * The scode probes one sandboxed launch can make before the harness is
 * spawned, which is when a run's `--timeout` starts. Each runs under
 * SCODE_VERSION_TIMEOUT_MS (src/cli-runtime/scode.ts), scaled for a
 * throttled process. A caller that bounds a whole `codemux` process (the
 * live gate and the session check, through src/launch/probe-allowance.ts)
 * adds this many bounds per launch. tests/scode-preamble-probes.test.ts counts the probes of a
 * real sandboxed run against these numbers.
 *
 * `--version`, three times: the launch gate before the harness version
 * probe (assertHarnessSupported in src/cli-runtime.ts, through
 * assertEarlyScodeFloor below), the launch itself (src/launch.ts, the same
 * function), and the shared runner at the spawn (runSandboxedWithStdin in
 * src/cli-runtime.ts, assertCompatibleScode).
 *
 * `--help`, at most twice: the keep-env capability when the launch injects
 * environment variables (resolveKeepEnvSandboxOptions) and the accounting
 * capability under `--sandbox-account` or `--sandbox-account-id`
 * (assertScodeSupportsAccounting).
 */
export const SCODE_LAUNCH_VERSION_PROBES = 3;
export const SCODE_LAUNCH_HELP_PROBES = 2;
export const SCODE_LAUNCH_PROBES = SCODE_LAUNCH_VERSION_PROBES + SCODE_LAUNCH_HELP_PROBES;

/**
 * Refuse a scode below the launch floor. `ownFloor` is the agent's entry
 * in SCODE_FLOORS, the table doctor reads, so a launch refusal and the
 * SANDBOX-TOO-OLD row cannot disagree on the number. On macOS every agent
 * has a floor (0.6.11, the release that denies the keychain services);
 * elsewhere an agent without its own floor is left to the shared runner,
 * as before. Wherever a floor applies, a missing scode is refused here
 * too, so nothing starts before that refusal.
 */
export async function assertEarlyScodeFloor(
  agent: AgentId, ownFloor: string | undefined, env: Record<string, string>, cwd: string
): Promise<void> {
  const floor = scodeLaunchFloor(ownFloor);
  if (ownFloor === undefined && floor === SCODE_MINIMUM_VERSION) return;
  const scode = resolveScodeExecutableForEnv(env, cwd);
  if (!scode) {
    throw new Error(`every sandboxed ${agent} run requires scode ${floor} or newer`);
  }
  try { await assertCompatibleScode(scode, cwd, env, ownFloor); }
  catch (error) {
    throw new Error(`every sandboxed ${agent} run requires scode ${floor} or newer: ${error instanceof Error ? error.message : String(error)}`);
  }
}
