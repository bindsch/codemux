// The version read for an experiment whose harness has no run version
// contract. The launch gate (assertSupportedHarnessVersion) probes only
// harnesses listed in HARNESS_CONTRACTS and returns null for the others,
// so an experiment that pins its serialization to one release has to read
// the installed version itself.

import { probeEnvironment } from "../environment.js";
import { resolveTrustedExecutable } from "../executable-security.js";
import { readLaunchVersion } from "../harness-compatibility.js";
import { HARNESS_CONTRACTS } from "../harness-contracts.js";
import type { AgentId } from "../types.js";
import { validateWorkingDirectory } from "../validation.js";

/** The experiment harnesses whose version is read here, because they have
 * no run contract and pin their experiment to one release. */
export const EXPERIMENT_VERSION_READ_AGENTS: readonly AgentId[] = ["gemini"];

/** `<binary> --version` printing a semantic version on its own line, the
 * form Gemini CLI 0.60.0 prints. */
const UNCONTRACTED_VERSION_PROBE = {
  versionArgs: ["--version"],
  pattern: /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/m,
} as const;

/** Reads the installed version of a harness without a run contract, with
 * the launch gate's own read (readLaunchVersion): the binary is resolved on
 * the launch PATH, trust-checked, and probed in the probe environment, with
 * one retry after a timeout. Null when the binary is missing, prints no
 * version, or was replaced while it was probed; a probe that timed out twice
 * throws VersionProbeTimeoutError (exit 75). A harness with a contract is
 * the launch gate's to read, so this returns null for it. */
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
  const { version, timeout } = await readLaunchVersion({
    agent, binaryName, workdir, contract: UNCONTRACTED_VERSION_PROBE,
    binary: resolveTrustedExecutable(binary, binaryName, workdir),
    probeEnvironment: probeEnvironment(environment, explicitPassthrough, Object.keys(environment)),
  });
  if (timeout !== null) throw timeout;
  return version;
}
