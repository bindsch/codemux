/** The interactive-run wait, split from src/process-runner.ts (review
 * round 169): everything `guardedWait` needs lives here, and
 * src/process-runner.ts re-exports the function so its importers are
 * unchanged. */

import { boundedExit, type BoundedExit } from "./bounded-exit.js";
import { signalProcess } from "./process-signal.js";
import { signalTreeFromMemory, watchTree } from "./process-tree-watch.js";
import {
  createTerminationTarget,
  waitForDescendantsGrace,
  type TerminationTarget,
} from "./process-tree.js";
import { SIGNAL_EXIT_CODE, validateTimeout } from "./process-runner.js";
import { forceKillDelayMs } from "./process-runner-exit.js";
import { beginGuardedWait, endGuardedWait } from "./process-runner-signals.js";

/** The window inside which three SIGINTs count as the burst that forces the
 * child's termination; exported for the tests that pace it. */
export const SIGNAL_BURST_WINDOW_MS = 1_000;
const TIMEOUT_EXIT_CODE = 124;

/** The stop of each guarded wait in progress: it ends the child that wait spawned. */
const stoppers = new Set<() => void>();
/** Stops every child a guarded wait of this process spawned and is still
 * waiting for: SIGTERM to the child and its whole tree, SIGKILL to the tree
 * after the grace period, exit 143. A spend limit kept from a harness's own
 * records ends a TUI launch with it (src/tui-budget.ts).
 *
 * The SIGTERM is tree-scoped, unlike the one a SIGTERM sent to codemux
 * forwards. A sandboxed child is scode's shell, which runs its own TERM
 * trap only after the harness beneath it exits, so a SIGTERM to that child
 * alone never reaches the harness. Live on 2026-12-24 (macOS, Claude Code
 * 2.1.337): with the child-only signal the TUI stayed open for the whole
 * grace period, 25 s after the limit was read, took another prompt and
 * sent another paid request. Returns whether any wait was in progress. */
export function stopGuardedChildren(): boolean {
  for (const stop of [...stoppers]) stop();
  return stoppers.size > 0;
}

let treesWatched = false;
/** Called by a launch that may call `stopGuardedChildren`: from now on
 * every guarded wait of this process samples its child's tree while it
 * waits (src/process-tree-watch.ts), so the stop does not depend on a
 * process-table read made at that moment. A guarded child leads no
 * process group, so without a remembered tree a stop whose read failed
 * reached only the child itself. */
export function watchGuardedTrees(): void {
  treesWatched = true;
  for (const watch of [...unwatched]) watch();
}
/** Starts the watch of each wait in progress that has none yet. */
const unwatched = new Set<() => void>();

/**
 * SIGTERM now, SIGKILL after the grace period. `termScope` decides whether the
 * initial SIGTERM reaches the whole tree (non-interactive runs) or only the
 * child (interactive runs, which get the grace period to shut down their own
 * children); "memory" is the tree-scoped stop that does not wait for a table
 * read. The SIGKILL escalation always covers the tree.
 */
function forceKillAfterGrace(
  target: TerminationTarget,
  termScope: "process" | "tree" | "memory",
  graceMs: number
): ReturnType<typeof setTimeout> {
  if (termScope === "memory") signalTreeFromMemory(target, "SIGTERM");
  else signalProcess(target, "SIGTERM", termScope);
  return setTimeout(
    () => signalProcess(target, "SIGKILL", "tree"),
    graceMs
  );
}

/**
 * Wait for an interactive process the caller has not spawned yet,
 * shielding it from signals that would otherwise propagate through the
 * process group and kill grandchildren (e.g. a Playwright browser).
 *
 * The wait takes the spawn itself as a function and installs its three
 * signal handlers before calling it (review round 223), the order the
 * captured runner has used since round 169: until the first process.on
 * there is no handler at the operating-system level, so a SIGTERM or
 * SIGHUP that landed between the spawn and the installation took codemux's
 * default disposition and left the child and its sandbox running. A spawn
 * that throws removes the handlers again before the refusal propagates,
 * and no caller can pass a pre-spawned child, so the window cannot reopen.
 *
 * - SIGINT: swallowed in parent, because a terminal Ctrl-C reaches the
 *   foreground child through the shared process group too. It is never
 *   forwarded: a SIGINT sent to codemux alone (`kill -INT`) cannot be told
 *   apart from the terminal's inside a handler, and a forward would hand
 *   a second interrupt to every harness that keeps running after a
 *   terminal Ctrl-C, which several treat as "quit" (review round 211; the
 *   limit is documented in docs/cli.md). Rapid triple-SIGINT forces a
 *   SIGTERM to the child; from outside, SIGTERM or SIGHUP stops the run.
 * - SIGTERM/SIGHUP: forwarded to child only (a child-directed
 *   process.kill inside signalProcess), not broadcast, so
 *   the child gets the grace period to shut down its own children. The
 *   SIGKILL escalation after the grace period covers the whole process tree.
 * - Exit code: a timeout reports 124, a termination signal codemux received
 *   (SIGTERM, SIGHUP, or the burst escalation) reports 143 whatever the
 *   child then exited with -- the documented signal exit, so a child that
 *   answers the forwarded SIGTERM with 0 cannot read as a normal completion
 *   (round 211). Every other end reports the child's own exit code.
 */
export async function guardedWait(
  spawn: () => ReturnType<typeof Bun.spawn>,
  timeoutMs?: number,
  /** SIGTERM-to-SIGKILL interval when longer than FORCE_KILL_DELAY_MS
   * (a Claude launch on the shared login, src/claude-shared-login.ts). */
  terminationGraceMs?: number
): Promise<number> {
  if (timeoutMs !== undefined) validateTimeout(timeoutMs);
  // Null until the spawn returned. No handler can run inside the
  // synchronous stretch that installs it and spawns, but the handler
  // checks anyway, so the type says what the code does (as in
  // process-runner.ts, review round 169).
  let target: TerminationTarget | null = null;
  let forceKillDeadline = 0;
  // True once a termination signal reached codemux (SIGTERM, SIGHUP, or the
  // burst escalation; a timeout arms the same path but 124 wins first):
  // the wait then reports 143 whatever the child exited with.
  let terminated = false;
  const armForceKill = (termScope: "process" | "memory" = "process"): void => {
    terminated = true;
    if (target === null || forceKillTimer !== null) return;
    if (target.childExited) {
      signalProcess(target, "SIGTERM", "tree");
      return; // the existing descendant grace deadline still owns SIGKILL
    }
    // One read of the grace: the SIGKILL timer and the deadline agree.
    const graceMs = Math.max(forceKillDelayMs(), terminationGraceMs ?? 0);
    forceKillTimer = forceKillAfterGrace(target, termScope, graceMs);
    // Measured from SIGTERM delivery, after the table read inside it, so a
    // slow enumeration cannot eat into the grace period.
    forceKillDeadline = performance.now() + graceMs;
    // A child the SIGKILL does not end is given up on, not waited for.
    giveUpTimer = setTimeout(() => leader?.killed(), graceMs);
  };
  let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
  let leader: BoundedExit<number> | null = null;
  let sigintCount = 0;
  let sigintTimer: ReturnType<typeof setTimeout> | null = null;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const onSigint = () => {
    // A FIXED window from the burst's first interrupt, the one docs/cli.md
    // documents ("three SIGINTs within a second"): re-arming the reset on
    // every interrupt made the window slide, so presses at 0, 0.9 and
    // 1.8 s -- never three inside one second -- still forced the child's
    // termination (review round 351). The first interrupt of a burst
    // starts the window; the timer ends it and the next interrupt starts
    // a new one.
    if (sigintCount === 0) {
      if (sigintTimer) clearTimeout(sigintTimer);
      sigintTimer = setTimeout(() => {
        sigintCount = 0;
        sigintTimer = null;
      }, SIGNAL_BURST_WINDOW_MS);
    }
    sigintCount++;
    if (sigintCount >= 3) armForceKill();
  };
  const onSigterm = () => {
    armForceKill();
  };
  const onSighup = () => {
    armForceKill();
  };

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);
  beginGuardedWait();

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = spawn();
  } catch (error) {
    // Nothing is running and no timer is armed: undo the handlers and let
    // the refusal propagate, the same undo the captured runner does when
    // its spawn throws.
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    endGuardedWait();
    throw error;
  }
  const tree = target = createTerminationTarget(proc);
  const stopTree = (): void => { armForceKill("memory"); };
  stoppers.add(stopTree);
  const watch: { end: (() => void) | null } = { end: null };
  const beginWatch = (): void => { unwatched.delete(beginWatch); watch.end ??= watchTree(tree); };
  if (treesWatched) beginWatch(); else unwatched.add(beginWatch);

  if (timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      armForceKill();
    }, timeoutMs);
  }

  try {
    const exitCode = await (leader = boundedExit(proc.exited, () => SIGNAL_EXIT_CODE, proc)).exited;
    return timedOut ? TIMEOUT_EXIT_CODE : terminated ? SIGNAL_EXIT_CODE : exitCode;
  } finally {
    stoppers.delete(stopTree);
    unwatched.delete(beginWatch);
    watch.end?.();
    if (sigintTimer) clearTimeout(sigintTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (giveUpTimer) clearTimeout(giveUpTimer);
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
      // The child exited on SIGTERM before the grace period ran out, so the
      // scheduled tree-scoped SIGKILL was canceled with it. Its remembered
      // descendants keep the rest of the grace period, then get the SIGKILL
      // they were promised; otherwise they would outlive the run for good.
      // The signal listeners stay installed until this is done, so a second
      // Ctrl-C or SIGTERM in that window cannot kill codemux first. The
      // SIGKILL is unconditional: cheap when nothing is left, and the only
      // escalation there is when the table could not be read.
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
      // A Ctrl-C during that wait re-armed the burst timer; clear it again
      // so no pending timer keeps the event loop alive after we return.
      if (sigintTimer) clearTimeout(sigintTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    }
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    endGuardedWait();
  }
}
