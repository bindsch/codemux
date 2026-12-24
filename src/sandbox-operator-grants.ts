import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { loadConfig } from "./config.js";
import { containsPath } from "./sandbox-command.js";
import { canonicalSandboxBlockPath } from "./session/registry/format.js";
import type { SandboxOptions } from "./sandbox.js";
import { UsageRefusalError } from "./validation.js";

/** The operator's `sandboxAllowRo` configuration: paths every sandboxed
 * launch may read and execute but not write. It exists for programs the
 * harness starts from outside the project and its own state, such as hook
 * scripts, which a strict sandbox otherwise cannot open. The list is a
 * property of the machine, not of one launch, so it is read from the
 * configuration file in every mode and is not a session record field.
 * A launch that runs without the operator's customization takes none
 * (`noOperatorGrants`): the listed directories may hold instruction files. */
export function configuredReadOnlyGrants(load: () => { sandboxAllowRo?: readonly string[] } = loadConfig): readonly string[] {
  return load().sandboxAllowRo ?? [];
}

/** Adds the configured read-only paths to one launch's sandbox options. */
export function withOperatorReadOnlyGrants<T extends SandboxOptions | undefined>(
  options: T, configured: readonly string[] = configuredReadOnlyGrants()
): T {
  if (options === undefined || options.noOperatorGrants === true || configured.length === 0) return options;
  return { ...options, allowReadOnlyPaths: configured };
}

/** A configured path that would expose more than a program directory: the
 * filesystem root, the account home, or a directory that holds the home. */
function tooBroad(path: string, home: string): boolean {
  return path === "/" || containsPath(path, home);
}

/** The scode arguments for the configured read-only paths, appended to
 * `readOnlyGrants` as they are emitted. A path that does not exist is
 * skipped. A path under a block, or one that holds a block, is omitted:
 * the block wins, as for the runtime grants, so a hermetic launch that
 * blocks the operator's harness store does not reopen hook files in it. */
export function operatorReadOnlyArguments(
  configured: readonly string[],
  blockedPaths: readonly string[],
  environment: NodeJS.ProcessEnv,
  supportsAllowRo: boolean,
  grants: readonly string[],
  readOnlyGrants: string[]
): string[] {
  if (configured.length === 0) return [];
  const home = canonicalSandboxBlockPath(environment.HOME || homedir());
  const blocks = blockedPaths.map(canonicalSandboxBlockPath);
  const argv: string[] = [];
  for (const raw of configured) {
    if (typeof raw !== "string" || !isAbsolute(raw) || raw.includes("\0")) {
      throw new UsageRefusalError("sandboxAllowRo requires absolute paths");
    }
    const path = canonicalSandboxBlockPath(raw);
    if (tooBroad(path, home)) {
      throw new UsageRefusalError(`sandboxAllowRo refuses ${raw}: it holds the whole account home; name the program directory instead`);
    }
    if (!existsSync(path)) continue;
    if (blocks.some((block) => containsPath(block, path) || containsPath(path, block))) continue;
    if ([...grants, ...readOnlyGrants].some((grant) => containsPath(canonicalSandboxBlockPath(grant), path))) continue;
    // Only a grant that would be emitted needs the newer scode: a list
    // whose paths are all missing, blocked, or redundant refuses nothing.
    if (!supportsAllowRo) {
      throw new UsageRefusalError("sandboxAllowRo requires scode 0.6.7 or newer for read-only path grants");
    }
    readOnlyGrants.push(path);
    argv.push("--allow-ro", path);
  }
  return argv;
}
