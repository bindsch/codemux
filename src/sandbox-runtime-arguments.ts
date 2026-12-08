import { assertNoCallerBlockOverStateDirs } from "./sandbox-block-conflicts.js";
import { containsPath, StrictSandboxRefusalError } from "./sandbox-command.js";
import { strictReadOnlyRuntimeGrants, strictRuntimeGrants } from "./sandbox-runtime-grants.js";
import { canonicalSandboxBlockPath } from "./session/registry/format.js";
import type { SandboxOptions } from "./sandbox.js";
import { UsageRefusalError } from "./validation.js";

/** The scode arguments for strict's runtime grants, appended to `grants`
 * and `readOnlyGrants` as they are emitted so the executable check that
 * follows sees them. `blockedPaths` holds the caller's blocks and the
 * launcher's isolation blocks. */
export function strictRuntimeGrantArguments(
  options: SandboxOptions,
  command: readonly string[],
  environment: NodeJS.ProcessEnv,
  cwd: string | undefined,
  blockedPaths: readonly string[],
  allowReadOnly: boolean,
  grants: string[],
  readOnlyGrants: string[]
): string[] {
  const argv: string[] = [];
  const callerBlocks = options.callerBlockPaths ?? blockedPaths;
  // Checked before launcher blocks suppress grants below: a private home
  // beneath a launcher block is reopened by the launch's own state grant,
  // so a caller block inside it would be dropped by scode.
  const runtimePaths = strictRuntimeGrants(options.agentId, command, environment, undefined, undefined, allowReadOnly);
  try {
    assertNoCallerBlockOverStateDirs(callerBlocks, runtimePaths);
  } catch (error) {
    if (error instanceof UsageRefusalError) throw new StrictSandboxRefusalError(error.message);
    throw error;
  }
  // Runtime detection must not reopen launcher isolation blocks. Private
  // state beneath an intentional parent block already has its own allow.
  const blocks = blockedPaths.map(canonicalSandboxBlockPath);
  for (const path of runtimePaths) {
    if (blocks.some((block) => containsPath(block, path) || containsPath(path, block))) continue;
    grants.push(path);
    argv.push("--allow", path);
  }
  if (!allowReadOnly) return argv;
  for (const path of strictReadOnlyRuntimeGrants(options.agentId, command, environment, cwd)) {
    // A block that covers the path wins: the grant is a convenience.
    if (blocks.some((block) => containsPath(block, path))) continue;
    // A block inside the directory also wins: the grant is omitted. Scode
    // 0.7.0 applies a block beneath a read-only grant, but the grants start
    // at 0.6.7, where that is not established.
    if (blocks.some((block) => containsPath(path, block))) continue;
    // Already readable through an earlier grant of the path or a parent.
    if ([...grants, ...readOnlyGrants].some((grant) => containsPath(canonicalSandboxBlockPath(grant), path))) continue;
    readOnlyGrants.push(path);
    argv.push("--allow-ro", path);
  }
  return argv;
}
