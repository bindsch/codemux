/**
 * The runner's termination timing constants, the signal exit code, and
 * the exit tail a signaled run takes — split from process-runner.ts at
 * the 500-line cap (review round 401, item 2). process-runner.ts
 * re-exports the constants, so every existing import path is unchanged.
 */
import { finishSignaledRun, shutdownBoundsMs } from "./process-runner-signals.js";
import { signalReportsSettled } from "./process-signal.js";
import { joinStderr, type StderrParts } from "./stderr-parts.js";
import { internalBoundMs, type BoundsReader } from "./throttle.js";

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
/** The grace waits in force: the constants above, scaled when codemux
 * itself runs throttled (src/throttle.ts). A child of a throttled codemux
 * is throttled too and needs the longer grace to shut down. Call sites
 * read these, never the raw constants (tests/throttle.test.ts enforces
 * it). The experiment bridge, relay and server read them too, so the
 * bridge's abandonment stays later than the runner's and the server's
 * cleanup under every factor, as it does without scaling. */
export const forceKillDelayMs = (): number => shutdownBoundsMs(FORCE_KILL_DELAY_MS)[0];
export const pipeGiveUpMs = (): number => internalBoundMs(PIPE_GIVE_UP_MS);
export const bridgeCloseAbandonMs = (): number => internalBoundMs(BRIDGE_CLOSE_ABANDON_MS);
/** `graceMs` is a run's own longer SIGTERM-to-SIGKILL interval (`terminationGraceMs`): the peer
 * wait grows by what it adds to the force-kill delay. One read of the factor for both. */
export const signaledPeerWaitMs = (graceMs = 0, bounds: BoundsReader = shutdownBoundsMs): number => {
  const [peerWaitMs, forceKillMs] = bounds(SIGNALED_PEER_WAIT_MS, FORCE_KILL_DELAY_MS);
  return peerWaitMs + Math.max(0, graceMs - forceKillMs);
};
/** The waits one termination arms, from one reading of the throttle factor:
 * SIGTERM to SIGKILL, and SIGTERM to abandoning the pipes. One termination
 * reads this once. Separate reads can straddle the move to background
 * priority: a 2 s grace deadline beside an 8 s SIGKILL timer ends the
 * descendant grace wait before SIGKILL is sent. */
export const terminationBounds = (bounds: BoundsReader = shutdownBoundsMs, graceMs = 0): { forceKillMs: number; giveUpMs: number } => {
  const [forceKillMs, giveUpMs] = bounds(FORCE_KILL_DELAY_MS, FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS);
  // A run's own longer grace (`terminationGraceMs`, src/claude-shared-login.ts) moves both waits
  // by the same amount. It is the caller's value and is not scaled, as in process-guarded-wait.ts.
  const extraMs = Math.max(0, graceMs - forceKillMs);
  return { forceKillMs: forceKillMs + extraMs, giveUpMs: giveUpMs + extraMs };
};

// 128 + SIGTERM: the child tree was terminated after a signal to codemux.
export const SIGNAL_EXIT_CODE = 143;

/** How long a process the agent left running may hold a captured pipe open
 * after the agent's own exit. Then the runner stops the tree the way a
 * timeout does, and the run keeps the agent's exit status. Without this
 * bound a harness that exited 0 beside a child holding its stdout waited
 * out the whole run timeout and was reported as 124 (review a30). */
export const leftoverOutputMs = (): number => internalBoundMs(FORCE_KILL_DELAY_MS);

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

/** The runner's own line for a timeout, as it stands in the run's stderr. */
export const timeoutDiagnostic = (timeoutMs: number): string => `Error: agent timed out after ${timeoutMs}ms\n`;

/** The stderr of a finished captured run: what the child wrote, then the
 * runner's own diagnostic and notes. The diagnostic starts its own line: a
 * child whose last stderr line had no newline would otherwise share it
 * (review round 265). */
export const capturedStderr = (captured: string, state: StderrState): string => joinStderr(capturedStderrParts(captured, state));

interface StderrState {
  timedOut: boolean; signaled: boolean; timeoutMs: number;
  /** The stderr stop rule's reason (process-stderr-stop.ts): the run's diagnostic when neither a timeout nor a signal ended it. */
  stopReason?: string | null;
  /** The pipe reads were abandoned: a process no signal reached still holds one. */
  pipesAbandoned: boolean;
  /** A write of the child's input never settled after the child exited. */
  stdinOrphan: boolean;
  /** The tree was stopped after the agent's own exit (leftoverOutputMs). */
  leftoverStopped: boolean;
}

/** The same text in its parts (src/stderr-parts.ts). */
export function capturedStderrParts(captured: string, state: StderrState): StderrParts {
  const separated = captured === "" || captured.endsWith("\n") ? captured : `${captured}\n`;
  const stdinNote = state.stdinOrphan
    ? "Note: a process out of the runner's reach kept the input open after the child exited; it may still be running\n" : "";
  const abandonedAfter = (cause: string): string => !state.pipesAbandoned ? ""
    : `Note: a process out of the runner's reach kept the output open after the ${cause}; it may still be running\n`;
  const ended = (diagnostic: string, notes: string): StderrParts => ({ child: separated, diagnostic, notes });
  if (state.timedOut) return ended(timeoutDiagnostic(state.timeoutMs), `${abandonedAfter("timeout")}${stdinNote}`);
  if (state.signaled) return ended("Error: agent interrupted by a signal\n", "");
  if (state.stopReason != null) return ended(`${state.stopReason}\n`, `${abandonedAfter("stop")}${stdinNote}`);
  const leftover = !state.leftoverStopped ? ""
    : state.pipesAbandoned ? "Note: a process out of the runner's reach kept the output open after the agent exited; it may still be running\n"
    : "Note: a process the agent left running kept the output open after the agent exited; codemux stopped it\n";
  const notes = `${leftover}${stdinNote}`;
  return { child: notes === "" ? captured : separated, diagnostic: "", notes };
}

/** A signaled run's adapter cleanup and interruption receipt (`onSignaled`), bounded by the
 * force-kill delay. A rejection or an overrun is reported and never replaces the signal exit. */
export async function awaitSignaledCleanup(onSignaled: (() => void | Promise<void>) | undefined): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => onSignaled?.()),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(
          "adapter cleanup and interruption receipt remain incomplete after the signal cleanup grace"
        )), forceKillDelayMs());
      }),
    ]);
  }
  catch (error) { console.error(`Note: cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
  finally { clearTimeout(deadline); }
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
  // A refused group signal may still wait for its one-group read (at most
  // that read's bound); its report is decided before the exit.
  await signalReportsSettled();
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
