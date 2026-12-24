import { canonicalSandboxBlockPath } from "./session/registry/format.js";
import { UsageRefusalError } from "./validation.js";

/** Refuses a caller-supplied `--sandbox-block` path that overlaps — in
 * EITHER direction — a directory the launcher itself must allow as
 * harness state. A block that equals or contains the state directory
 * loses to scode's ordering: scode emits the block first and the child
 * allow after it, so the pair silently re-opens exactly the blocked tree
 * (review round 9, edges finding 1). A block INSIDE the state directory
 * loses to scode's resolution: the launcher's recursive `--allow` of the
 * state directory covers its descendants, and scode drops a descendant
 * block from its blocked set, so the block never reaches the child at all
 * (review round 20, contracts-2 finding 1 — a block of the session's own
 * `.credentials.json` was emitted and then silently discarded). The
 * launcher's own project-settings blocks are the deliberate exception —
 * the allow child of a block is that design — so the check runs where the
 * caller's blocks are still alone, before the launcher appends its own
 * (launch.ts, session/cli-launch.ts).
 * Both sides are canonicalized with the registry's own rule
 * (canonicalSandboxBlockPath) before the prefix tests: scode collapses
 * `..` and trailing slashes and dereferences symlinks, so a raw-spelling
 * comparison let `/tmp/state/`, `/tmp/state/../state`, and a symlink
 * alias of a state directory through (review round 10, contracts 4,
 * edges 2, contracts-2 1). The refusal names the caller's raw spelling
 * and the state directory as given. */
export function assertNoCallerBlockOverStateDirs(
  callerBlockPaths: readonly string[],
  harnessStateDirs: readonly string[]
): void {
  const stateDirs = harnessStateDirs.map((dir) => canonicalSandboxBlockPath(dir));
  for (const blocked of callerBlockPaths) {
    const canonicalBlocked = canonicalSandboxBlockPath(blocked);
    // The canonical form never ends in a slash except for the root, whose
    // descendant prefix stays "/" — every absolute state directory starts
    // with it — instead of "//", which matched nothing and let a caller
    // block of "/" re-open every state tree (review round 11, edges 1).
    const descendantPrefix = canonicalBlocked === "/" ? "/" : `${canonicalBlocked}/`;
    for (let index = 0; index < stateDirs.length; index += 1) {
      const directory = harnessStateDirs[index] as string;
      const canonicalDirectory = stateDirs[index] as string;
      if (
        canonicalDirectory === canonicalBlocked ||
        canonicalDirectory.startsWith(descendantPrefix)
      ) {
        throw new UsageRefusalError(
          `--sandbox-block ${blocked} covers the launch's own harness state directory ${directory}, ` +
            "which the launch must allow; scode would re-allow it after the block. Remove the block or narrow it."
        );
      }
      // The reverse overlap, with the root's prefix spelled the same way:
      // a state directory of "/" would recursively allow everything and
      // drop every caller block beneath it.
      const statePrefix = canonicalDirectory === "/" ? "/" : `${canonicalDirectory}/`;
      if (canonicalBlocked.startsWith(statePrefix)) {
        throw new UsageRefusalError(
          `--sandbox-block ${blocked} sits inside the launch's own harness state directory ${directory}, ` +
            "which the launch must allow recursively; scode drops a block beneath its own allow, so the block cannot be honored. " +
            "Remove the block or move it outside the state directory."
        );
      }
    }
  }
}

/** Refuses a hidden instruction file that scode would leave readable.
 * Scode resolves a block's symlinks and denies the link name and its
 * target, so a hidden `AGENTS.md` that is a link stays hidden (scode
 * 0.7.1 `--dry-run`, read 2026-12-11). The one exception is a target
 * inside a writable grant: the allow wins and scode drops the block under
 * every spelling. A project link into the launch's own private home (a
 * session's earlier turn can write both) would then be loaded as
 * instructions by a hermetic launch. Called with the final grants. */
export function assertInstructionBlocksHold(instructionBlockPaths: readonly string[], writableGrants: readonly string[]): void {
  if (instructionBlockPaths.length === 0 || writableGrants.length === 0) return;
  const grants = writableGrants.map((grant) => canonicalSandboxBlockPath(grant));
  for (const blocked of instructionBlockPaths) {
    const canonical = canonicalSandboxBlockPath(blocked);
    const grant = grants.findIndex((directory) => canonical === directory || canonical.startsWith(directory === "/" ? "/" : `${directory}/`));
    if (grant === -1) continue;
    throw new UsageRefusalError(
      `--hermetic cannot hide the project instruction file ${blocked}: it resolves to ${canonical}, inside the launch's own writable ` +
        `directory ${writableGrants[grant] as string}, where the sandbox drops the block. Remove the link and launch again.`
    );
  }
}
