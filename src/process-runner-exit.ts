/**
 * The runner's termination timing constants, the signal exit code, and
 * the exit tail a signaled run takes — split from process-runner.ts at
 * the 500-line cap (review round 401, item 2). process-runner.ts
 * re-exports the constants, so every existing import path is unchanged.
 */
import { finishSignaledRun } from "./process-runner-signals.js";

export const FORCE_KILL_DELAY_MS = 2_000;
// After a timeout's SIGKILL escalation, how much longer to keep reading the
// captured pipes before abandoning them. A descendant no signal can reach
// (orphaned into another process group before the first snapshot) may hold
// them open forever; the run must still return.
export const PIPE_GIVE_UP_MS = 1_000;
/**
 * How long the experiment bridge's close() waits for finalization before
 * abandoning it (review round 331, item 18). Strictly longer than
 * finalization's own bounds, so the abandonment never replaces a real
 * outcome: the server's close drains for FORCE_KILL_DELAY_MS +
 * PIPE_GIVE_UP_MS, the inventory recheck waits PIPE_GIVE_UP_MS more, and
 * one PIPE_GIVE_UP_MS is margin (review round 334: an equal bound raced
 * the server's shutdown and won).
 */
export const BRIDGE_CLOSE_ABANDON_MS = FORCE_KILL_DELAY_MS + 3 * PIPE_GIVE_UP_MS;
// What a signaled run's cleanup can take once the signal has landed (the
// force-kill delay, the pipe give-up, the protocol cleanup's grace, and
// the interruption receipt's grace), plus a second of margin so a peer
// that used every deadline still runs its last continuation first.
export const SIGNALED_PEER_WAIT_MS = FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS + 2 * FORCE_KILL_DELAY_MS + 1_000;
// 128 + SIGTERM: the child tree was terminated after a signal to codemux.
export const SIGNAL_EXIT_CODE = 143;

/** How long a process the agent left running may hold a captured pipe open
 * after the agent's own exit. Then the runner stops the tree the way a
 * timeout does, and the run keeps the agent's exit status. Without this
 * bound a harness that exited 0 beside a child holding its stdout waited
 * out the whole run timeout and was reported as 124 (review a30). */
export const LEFTOVER_OUTPUT_MS = FORCE_KILL_DELAY_MS;

/** The leader's part of the termination grace: wait until the child itself
 * has exited or the deadline (a `performance.now()` instant) passes. The
 * descendant wait (waitForDescendantsGrace) polls remembered descendants
 * only, so a child with no children got SIGKILL right after SIGTERM on the
 * path that does not await the child's exit first (review a32). */
export async function waitForLeaderGrace(exited: Promise<unknown>, deadline: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); });
  try { await Promise.race([exited.then(() => {}, () => {}), expired]); }
  finally { clearTimeout(timer); }
}

/** The stderr of a finished captured run: what the child wrote, then the
 * runner's own diagnostic and notes. The diagnostic starts its own line: a
 * child whose last stderr line had no newline would otherwise share it
 * (review round 265). */
export function capturedStderr(captured: string, state: {
  timedOut: boolean; signaled: boolean; timeoutMs: number;
  /** The pipe reads were abandoned: a process no signal reached still holds one. */
  pipesAbandoned: boolean;
  /** A write of the child's input never settled after the child exited. */
  stdinOrphan: boolean;
  /** The tree was stopped after the agent's own exit (LEFTOVER_OUTPUT_MS). */
  leftoverStopped: boolean;
}): string {
  const separated = captured === "" || captured.endsWith("\n") ? captured : `${captured}\n`;
  const stdinNote = state.stdinOrphan
    ? "Note: a process out of the runner's reach kept the input open after the child exited; it may still be running\n" : "";
  if (state.timedOut) {
    const abandoned = state.pipesAbandoned
      ? "Note: a process out of the runner's reach kept the output open after the timeout; it may still be running\n" : "";
    return `${separated}Error: agent timed out after ${state.timeoutMs}ms\n${abandoned}${stdinNote}`;
  }
  if (state.signaled) return `${separated}Error: agent interrupted by a signal\n`;
  const leftover = !state.leftoverStopped ? ""
    : state.pipesAbandoned ? "Note: a process out of the runner's reach kept the output open after the agent exited; it may still be running\n"
    : "Note: a process the agent left running kept the output open after the agent exited; codemux stopped it\n";
  const notes = `${leftover}${stdinNote}`;
  return notes === "" ? captured : `${separated}${notes}`;
}

/** The exit tail every signaled run takes (review rounds 171 and 174):
 * the last signaled run to finish prints the line and exits; an earlier
 * one still waits no longer than the peer bound and then exits itself, so
 * nothing a peer does can hold codemux open after a signal. The caller
 * passes its own cleanup note and the peer bound; the run returns to no
 * caller either way. */
export async function exitSignaledRun(options: {
  cleanupNote?: string;
  peerWaitMs: number;
}): Promise<never> {
  // The signal meant "stop codemux", not "skip this step": an interrupted
  // version probe must not fall through to the launch. The launch's
  // receipt is written first: recordCompletedLaunch never runs.
  if (options.cleanupNote) console.error(`Note: ${options.cleanupNote}`);
  if (!finishSignaledRun()) await Bun.sleep(options.peerWaitMs);
  console.error("codemux: interrupted; the agent's process tree was terminated");
  process.exit(SIGNAL_EXIT_CODE);
}

/** A duplex sink that sets `completeAfterEndMs` says its `end()` call means
 * the result is complete. A child still running that long after `end()`, or
 * one that exited and left a descendant holding its pipes, is stopped and
 * the run keeps the sink's result: Kimi's ACP server did not exit on a
 * closed stdin after a background task had run (live, Kimi 2.7.2,
 * 2026-12-11), and the run sat until its timeout with the answer in hand.
 * The timer is not referenced: a run that ended in time leaves nothing. */
export function afterSinkEnd(sink: { completeAfterEndMs?: number; failedAfterEndMs?: number } | undefined,
  stop: (completed: boolean) => void): void {
  const complete = sink?.completeAfterEndMs;
  // A sink that failed sets `failedAfterEndMs` instead: its child is stopped
  // the same way, and the run is not counted as complete.
  const grace = complete ?? sink?.failedAfterEndMs;
  if (grace !== undefined) setTimeout(() => stop(complete !== undefined), grace).unref?.();
}
