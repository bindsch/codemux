// The version read for an experiment whose harness has no run version
// contract. The launch gate (assertSupportedHarnessVersion) probes only
// harnesses listed in HARNESS_CONTRACTS and returns null for the others,
// so an experiment that pins its serialization to one release has to read
// the installed version itself.

import { probeEnvironment } from "../environment.js";
import { resolveTrustedExecutable } from "../executable-security.js";
import { probeHarnessVersion } from "../harness-compatibility.js";
import { HARNESS_CONTRACTS } from "../harness-contracts.js";
import type { AgentId } from "../types.js";
import { validateWorkingDirectory } from "../validation.js";

/** `<binary> --version` printing a semantic version on its own line, the
 * form Gemini CLI 0.60.0 prints. */
const UNCONTRACTED_VERSION_PROBE = {
  versionArgs: ["--version"],
  pattern: /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/m,
} as const;

/** Reads the installed version of a harness without a run contract, with
 * the launch gate's own rules: the binary is resolved on the launch PATH,
 * trust-checked, and probed in the probe environment. Null when the binary
 * is missing or prints no version. A harness with a contract is the launch
 * gate's to read, so this returns null for it. */
export async function readUncontractedHarnessVersion(
  agent: AgentId,
  binaryName: string,
  cwd: string | undefined,
  environment: Record<string, string>,
  explicitPassthrough: readonly string[] = []
): Promise<string | null> {
  if (HARNESS_CONTRACTS[agent] !== undefined) return null;
  const workdir = validateWorkingDirectory(cwd) ?? process.cwd();
  const binary = Bun.which(binaryName, { PATH: environment.PATH ?? "" });
  if (!binary) return null;
  return probeHarnessVersion(
    resolveTrustedExecutable(binary, binaryName, workdir),
    UNCONTRACTED_VERSION_PROBE,
    workdir,
    probeEnvironment(environment, explicitPassthrough, Object.keys(environment)),
    binaryName
  );
}
