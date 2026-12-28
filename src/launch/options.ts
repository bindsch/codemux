// What a caller passes to launchRunRequest (src/launch.ts). Split from
// launch.ts at the 500-line cap; launch.ts re-exports the type.
import type { SandboxPolicyOverrides } from "../sandbox-policy.js";
import type { AutonomyLevel } from "../types.js";

export interface LaunchOptions {
  sandbox: boolean;
  sandboxPolicyOverrides?: SandboxPolicyOverrides;
  /** The autonomy the caller asked for; it selects the scode policy. */
  requestedAutonomy: AutonomyLevel;
  timeoutMs?: number;
  cwd?: string;
  /** Version already obtained by the CLI compatibility gate. */
  harnessVersion?: string | null;
  /** Which command asked for this launch: the call ledger's `kind` field.
   * Absent means "run" — the default caller. */
  kind?: "run" | "check";
  /** Holds a run slot (src/run-slots.ts): the agent gets CODEMUX_RUN_SLOTS=0. */
  runSlotHeld?: boolean;
  /** `--print-sandbox`: the launch resolves and prints its scode argv
   * instead of running the harness. The sandboxed path still runs its
   * preflight (probes, validation, option resolution) so the printed argv
   * is the real one; nothing is spawned, recorded, or receipted. Refused
   * with `experimentMcp`: the relay is minted at start, so its argv cannot
   * be shown without starting it. */
  printSandbox?: boolean;
}
