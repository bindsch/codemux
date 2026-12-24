/**
 * The cache and state directories of a strict OpenCode launch that keeps
 * the operator's home (not hermetic, no caller-owned home).
 *
 * OpenCode installs provider and plugin packages under
 * `$XDG_CACHE_HOME/opencode/packages` and imports them again without
 * reinstalling (1.19.5, packages/core/src/npm.ts, `Npm.add`); `cache/bin`
 * holds its language servers. A sandboxed run that can write the
 * operator's cache can therefore plant code that the operator's next
 * unsandboxed OpenCode runs. The state directory is kept out for the same
 * reason as the cache.
 *
 * This covers the cache, the state and the install directory only. It is
 * not the rule that nothing a strict run writes is read by a later
 * unsandboxed OpenCode (review a34): scode's strict detection grants
 * OpenCode's configuration and data directories read-write
 * (`~/.config/opencode`, `~/.local/share/opencode`; scode 0.7.2,
 * HARNESS_CONFIG_PATHS), the data directory holds the login, the session
 * database and the snapshot repositories OpenCode runs git on, and the
 * strict directory itself lives inside it. docs/isolation.md states what
 * stays writable.
 *
 * A strict launch therefore gets a cache and a state directory that only
 * strict launches use: `<data directory>/.codemux-strict/.cache` and
 * `<data directory>/.codemux-strict/.local/state`. The command names them
 * through env(1) assignments, and the strict runtime grants
 * (sandbox-runtime-grants.ts) open them and never the operator's own.
 * The directory is shared by strict launches, so a package one strict run
 * installs is loaded by later strict runs, inside their sandbox. The
 * operator's `model.json` (the model preference) is copied in on every
 * launch, as for a hermetic run.
 */
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { carryOpencodeModelState } from "./opencode-hermetic.js";
import { ownDirectoryUnder } from "./own-directory.js";
import { sandboxIsStrict, type SandboxOptions, type ScodeTrustLevel } from "./sandbox.js";
import { StrictSandboxRefusalError } from "./sandbox-command.js";

/** The directory's name inside the real OpenCode data directory. */
export const OPENCODE_STRICT_DIR = ".codemux-strict";

/** Whether a launch takes the strict directories: `--sandbox-strict`
 * outside the untrusted preset, which grants no runtime state at all. */
export function opencodeStrictRuntimeApplies(sandbox: Pick<SandboxOptions, "strict" | "trust"> | undefined, trust?: ScodeTrustLevel): boolean {
  return sandbox?.strict === true && sandbox.trust !== "untrusted" && trust !== "untrusted" && sandboxIsStrict(sandbox, trust);
}

/** The env(1) assignments that move OpenCode's cache and state into the
 * strict directory. A real launch creates the directories first, each
 * checked as a real directory of this user: an earlier sandboxed run
 * could write the data directory and replace one with a link. A preview
 * (`printOnly`) creates and checks nothing. */
export function opencodeStrictRuntimeEnv(realDataDir: string, realStateDir: string, printOnly = false): string[] {
  const root = join(realDataDir, OPENCODE_STRICT_DIR);
  if (!printOnly) {
    try {
      mkdirSync(realDataDir, { recursive: true, mode: 0o700 });
      const what = "the strict OpenCode runtime directory";
      ownDirectoryUnder(realDataDir, [OPENCODE_STRICT_DIR, ".cache", "opencode"], what);
      const state = ownDirectoryUnder(realDataDir, [OPENCODE_STRICT_DIR, ".local", "state", "opencode"], what);
      refreshModelState(realStateDir, root, join(state, "model.json"));
    } catch (error) {
      throw new StrictSandboxRefusalError(`opencode --sandbox-strict cannot prepare its private cache and state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return [`XDG_CACHE_HOME=${join(root, ".cache")}`, `XDG_STATE_HOME=${join(root, ".local", "state")}`];
}

/** Replaces the strict state's `model.json` with the operator's current
 * one, or removes it when the operator has none. Only the name itself is
 * unlinked: a link is removed, never followed. */
function refreshModelState(realStateDir: string, root: string, target: string): void {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isDirectory()) throw new Error(`${target} is a directory`);
  if (stat !== undefined) unlinkSync(target);
  let skipped: string | null | undefined;
  try {
    skipped = carryOpencodeModelState(realStateDir, root);
  } catch (error) {
    // A concurrent strict launch wrote the same copy between the unlink and this write.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  if (typeof skipped === "string") console.error(`Warning: strict opencode launch keeps no model preference: ${skipped}`);
}
