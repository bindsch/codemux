import { withOperatorReadOnlyGrants } from "./sandbox-operator-grants.js";
import { previewProviderNet, withProviderNetTargets } from "./provider-net.js";
import { resolveTrustedCommand } from "./executable-security.js";
import { buildScodeCommand, type SandboxOptions } from "./sandbox.js";
import type { AutonomyLevel } from "./types.js";
import { assertCompatibleScode, resolveScodeExecutable, scodeSupportsAllowRo, scodeSupportsAllowStaged, scodeSupportsNoCredentialSync, scodeSupportsNoLoginStore } from "./cli-runtime/scode.js";

export interface VerifiedScodeFeatures {
  allowRo: boolean;
  allowStaged?: boolean;
  noLoginStore?: boolean;
  /** False only for a scode older than the switch (0.4.0). */
  noCredentialSync?: boolean;
  /** The installed scode's version, for the gates that need one. */
  version?: string;
  error?: string;
}

/** Probe once for the whole diagnostic table, using the launch version gate.
 * Without scode, retain the conservative static preview. */
export async function verifiedScodeFeatures(cwd: string): Promise<VerifiedScodeFeatures> {
  try {
    const scode = resolveScodeExecutable(cwd);
    if (!scode) return { allowRo: false };
    const version = await assertCompatibleScode(scode, cwd, process.env as Record<string, string>);
    return { allowRo: scodeSupportsAllowRo(version), allowStaged: scodeSupportsAllowStaged(version), noLoginStore: scodeSupportsNoLoginStore(version),
      noCredentialSync: scodeSupportsNoCredentialSync(version), version };
  } catch (error) {
    return { allowRo: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Resolve the same executable positions as run, TUI, and session spawns.
 * A missing or refused executable makes only this diagnostic row unavailable. */
export function verifiedScodeCommand(
  command: string[], cwd: string, autonomy: AutonomyLevel, options: SandboxOptions,
  features: VerifiedScodeFeatures = { allowRo: false }
): { command: string[]; error?: string } {
  try {
    const resolved = resolveTrustedCommand(command, "sandbox command", cwd, process.env.PATH ?? "");
    if (features.error) return { command: [], error: features.error };
    // --sandbox-provider-net: the preview refuses what the launch refuses
    // (no list for the harness, an scode without --net-proxy-port).
    const checked = previewProviderNet(withProviderNetTargets(options, undefined), features.version ?? null);
    return { command: buildScodeCommand(resolved, cwd, autonomy, withOperatorReadOnlyGrants(checked), "scode", process.env, features.allowRo, features.allowStaged, features.noLoginStore,
      undefined, features.noCredentialSync !== false) };
  } catch (error) {
    return { command: [], error: error instanceof Error ? error.message : String(error) };
  }
}
