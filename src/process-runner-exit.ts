/**
 * The runner's termination timing constants, the signal exit code, and
 * the exit tail a signaled run takes — split from process-runner.ts at
 * the 500-line cap (review round 401, item 2). process-runner.ts
 * re-exports the constants, so every existing import path is unchanged.
 */
import { finishSignaledRun } from "./process-runner-signals.js";
import { signalReportsSettled } from "./process-signal.js";
import { internalBoundMs, internalBoundsMs, type BoundsReader } from "./throttle.js";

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
export const forceKillDelayMs = (): number => internalBoundMs(FORCE_KILL_DELAY_MS);
export const pipeGiveUpMs = (): number => internalBoundMs(PIPE_GIVE_UP_MS);
export const bridgeCloseAbandonMs = (): number => internalBoundMs(BRIDGE_CLOSE_ABANDON_MS);
export const signaledPeerWaitMs = (): number => internalBoundMs(SIGNALED_PEER_WAIT_MS);
/** The waits one termination arms, from one reading of the throttle factor:
 * SIGTERM to SIGKILL, and SIGTERM to abandoning the pipes. One termination
 * reads this once. Separate reads can straddle the move to background
 * priority: a 2 s grace deadline beside an 8 s SIGKILL timer ends the
 * descendant grace wait before SIGKILL is sent. */
export const terminationBounds = (bounds: BoundsReader = internalBoundsMs): { forceKillMs: number; giveUpMs: number } => {
  const [forceKillMs, giveUpMs] = bounds(FORCE_KILL_DELAY_MS, FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS);
  return { forceKillMs, giveUpMs };
};
/** The runner's own line for a timeout, as it stands in the run's stderr. */
export const timeoutDiagnostic = (timeoutMs: number): string => `Error: agent timed out after ${timeoutMs}ms\n`;

// 128 + SIGTERM: the child tree was terminated after a signal to codemux.
export const SIGNAL_EXIT_CODE = 143;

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
