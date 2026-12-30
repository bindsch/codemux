import { signalProcess } from "./process-signal.js";
export { signalProcess } from "./process-signal.js";
import { assertExecutablesUnchanged, type ExecutableCheck } from "./executable-security.js";
import { captureLimitFailure, OutputLimitError, readBounded } from "./process-capture.js";
import { trackStdinDelivery } from "./process-stdin.js";
import { writeRunStdin } from "./process-stdin-repeat.js";
import { withSpawnStdin, type SpawnStdin } from "./process-stdin-file.js";
import { beginCapturedCommand, endCapturedCommand, neverSettles, noteSignaledRun, signalShutdownPending } from "./process-runner-signals.js";
export { hasActiveCapturedCommand, hasActiveSignalOwner } from "./process-runner-signals.js";
export { guardedWait } from "./process-guarded-wait.js";
export { MAX_CAPTURE_BYTES, OUTPUT_LIMIT_EXIT_CODE } from "./process-capture.js";
import { createTerminationTarget, waitForDescendantsGrace, type TerminationTarget } from "./process-tree.js";
import { spawnGuarded, spawnScodeProbe } from "./guarded-spawn.js";
import { precheckChildKeychainHomes } from "./darwin-keychain-home.js";
import type { RunResult } from "./types.js";
import { STDERR_STOP_EXIT_CODE, stderrStopObserver, type StderrStopRule } from "./process-stderr-stop.js";

export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_ARGV_PROMPT_BYTES = 32 * 1024;
export const MAX_RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;

// The termination timing constants, the signal exit code, and the signaled
// exit tail live in process-runner-exit.ts (split at the 500-line cap, review
// round 401, item 2); re-exported here so every existing import path is unchanged.
export { BRIDGE_CLOSE_ABANDON_MS, FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS, SIGNAL_EXIT_CODE } from "./process-runner-exit.js";
import {
  CLEANUP_GRACE_MS, FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS,
  SIGNAL_EXIT_CODE,
  SIGNALED_PEER_WAIT_MS, failLate, knownReason, lateReason, notStarted, timeoutDiagnostic, exitSignaledRun,
} from "./process-runner-exit.js";

export const TIMEOUT_EXIT_CODE = 124;

/** A capture failure of a command that ran: the child was spawned and a
 * stream's output could not be captured (invalid UTF-8). Wrapping marks the
 * rejection — the launcher's ledger receipt keys on it to tell a run whose
 * harness ran from a refusal before the spawn (a missing scode, an
 * unresolved binary), which owes no receipt (review ul8). The message is
 * the wrapped failure's own, so the caller-facing error text is unchanged. */
export class CapturedRunFailure extends Error {
  constructor(failure: unknown) {
    super(failure instanceof Error ? failure.message : String(failure), {
      cause: failure,
    });
    this.name = "CapturedRunFailure";
  }
}

/** An incremental stdout consumer for a run whose harness streams more on
 * stdout than the capture bound can hold (opencode's `--format json`: every
 * tool's output rides the event lines). The runner feeds each decoded chunk
 * to `push` instead of accumulating the stream; the sink keeps only what it
 * needs, and `keptBytes` bounds that residue: past `MAX_CAPTURE_BYTES` the
 * run fails at the capture limit exactly as a whole-stream capture would,
 * with `finish()` as the partial output. */
export interface StdoutSink {
  /** Optional duplex protocol. The runner retains timeout and signal ownership.
   * `cwd` is the directory the child was spawned in, as the caller resolved it. */
  start?(write: (line: string) => void, end: () => void, abort: () => void, cwd?: string): void;
  beforeFileInput?(): void; // throws when the input must be withheld (withSpawnStdin, process-stdin-file.ts)
  closeProtocol?(): void | Promise<void>;
  /** Stop an external protocol process immediately on timeout or signal. */
  terminateProtocol?(options?: { timedOut: boolean }): void;
  /** One decoded chunk of the stdout stream, in arrival order. */
  push(chunk: string): void;
  /** The run's stdout once the stream has ended (or been abandoned). */
  finish(options?: { timedOut: boolean; aborted?: boolean }): string;
  /** What the sink is currently keeping, in bytes. */
  keptBytes(): number;
}

export function validateTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_RUN_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer from 1 to ${MAX_RUN_TIMEOUT_MS}`);
  }
}

export interface CapturedCommandOptions {
  cwd: string;
  env: Record<string, string>;
  stdinInput?: string | null;
  /** The adapter's `stdinRepeats`: feed `stdinInput` to the child for its
   * whole lifetime instead of writing it once and half-closing — for a
   * harness that reads EOF as acceptance (aider's canned declines), the
   * repeat is what keeps every yes-default prompt answered no (review
   * round 153; src/process-stdin-repeat.ts). Default false: one write,
   * then the half-close. */
  stdinRepeats?: boolean;
  /** The adapter's `stdinFromFile`: stdin is an unnamed regular file holding `stdinInput` (process-stdin-file.ts). */
  stdinFile?: boolean;
  timeoutMs?: number;
  /** Consumes stdout incrementally instead of capturing it whole. */
  stdoutSink?: StdoutSink;
  /** One-shot probes only: complete stdout permits success at the deadline. */
  outputComplete?: (stream: "stdout" | "stderr", output: string, ended: boolean) => boolean;
  /** Shown the child's stderr line by line (stderrStopScanner); a reason stops
   * this run's own process group and fails the run with it (process-stderr-stop.ts). */
  stderrStop?: StderrStopRule;
  /** Ends the run with exit 1 and the reason when it resolves to one, also a second after its end. */
  stopWhen?: Promise<string | null>;
  /** The time limit a timeout message names, when `timeoutMs` is what was left of it. */
  statedTimeoutMs?: number;
  /** The limit was used up before the start: a timeout, and nothing runs. */
  expired?: boolean;
  /** Called when a signal to codemux stops the run, right before the
   * runner exits 143. Await adapter cleanup and write the call receipt,
   * since the launch path never resumes. Rejections and waits beyond
   * CLEANUP_GRACE_MS are reported without replacing the signal exit. */
  onSignaled?: () => void | Promise<void>;
  /** This launch's own executable resolutions, forwarded to the pre-spawn
   * re-stat: a path with a check re-stats against that identity alone —
   * never another launch's record of a replaced binary — and a required
   * path with no recorded identity is refused instead of skipped. A caller
   * that resolved its own command (the launch paths) passes both; a caller
   * that runs a binary another module resolved passes neither and the
   * re-stat falls back to the process-wide identity list. */
  requiredPaths?: readonly string[];
  checks?: readonly ExecutableCheck[];
  /** `scode --version`/`--help` only (guarded-spawn.ts refuses any other argv): no
   * keychain-home check, so a print-only preview never writes the private home. */
  scodeProbe?: boolean;
}

export async function runCapturedCommand(
  command: string[],
  options: CapturedCommandOptions
): Promise<RunResult> {
  if (
    typeof command[0] !== "string" || command[0].length === 0 ||
    command.some((argument) => typeof argument !== "string" || argument.includes("\0"))
  ) throw new Error("command must contain non-NUL string arguments");
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  validateTimeout(timeoutMs);
  if (options.expired) return { ...notStarted(timeoutDiagnostic(options.statedTimeoutMs ?? timeoutMs), TIMEOUT_EXIT_CODE), timedOut: true };
  const refused = options.stopWhen && await knownReason(options.stopWhen);
  if (refused) return notStarted(`${refused}\n`, 1);
  if (options.outputComplete && options.stdoutSink) throw new Error("outputComplete cannot be combined with stdoutSink");
  // A signaled command exits codemux once its tree has ended; a child
  // started now would outlive that exit (review round 169).
  if (signalShutdownPending()) await neverSettles;
  const useProcessGroup = process.platform !== "win32";
  // The keychain-home check runs before the executable re-check, so no file
  // work sits between that re-check and the spawn (the spawn repeats it at no cost).
  if (!options.scodeProbe) precheckChildKeychainHomes(command, options.env, options.cwd);
  assertExecutablesUnchanged(command, "command", options.requiredPaths, options.checks);
  let timedOut = false;
  let stopReason = null as string | null;
  const stopScan = stderrStopObserver(options.stderrStop); // new lines only, never all of stderr again
  let outputCompleted = false;
  let stoppingCompletedLeader = false;
  let leaderExit: number | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  let forceKillDeadline = 0;
  let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
  // A signal to codemux goes to the child's whole process group and the run
  // completes normally, so exit handlers still see the child gone.
  let signaled = false;
  let captureFailed = false;
  let protocolAborted = false;
  let cleanupStarted = false;
  // Failure cleanup kills before closing the protocol; normal cleanup
  // kills afterward, including when a signal arrives during that close.
  let treeEnded = false;
  let terminationNote: string | undefined;
  let pipesAbandoned = false;
  let giveUpReads: () => void = () => {};
  const giveUp = new Promise<void>((resolve) => {
    giveUpReads = resolve;
  });
  // Only the bounded termination deadline abandons the child exit wait.
  let giveUpExit: () => void = () => {};
  const exitGiveUp = new Promise<void>((resolve) => { giveUpExit = resolve; });
  // Null until the spawn returned (review round 169).
  let target: TerminationTarget | null = null;
  let terminationStarted = false;
  const terminateRun = (): void => {
    if (target === null) return;
    const tree = target;
    // A signal during protocol cleanup still terminates the protocol and
    // records interruption. No tree timer is armed in that window:
    // the finally block waits for this deadline and kills the tree after
    // the bounded protocol close. Earlier termination arms the timers below.
    const firstTermination = !terminationStarted;
    terminationStarted = true;
    // Arm forced reaping before protocol code can throw; the server gets
    // SIGTERM before the harness, so it stops accepting work first.
    if (firstTermination) {
      forceKillDeadline = performance.now() + FORCE_KILL_DELAY_MS;
      if (!cleanupStarted) {
        forceKillTimer = setTimeout(() => signalProcess(tree, "SIGKILL", "tree"), FORCE_KILL_DELAY_MS);
        giveUpTimer = setTimeout(() => {
          pipesAbandoned = true;
          giveUpReads();
          giveUpExit(); tree.proc.unref?.(); // a child still there must not keep codemux running
        }, FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS);
      }
    }
    try { options.stdoutSink?.terminateProtocol?.({ timedOut }); }
    catch (error) {
      terminationNote ??= `protocol termination failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (firstTermination) signalProcess(tree, "SIGTERM", "tree");
  };
  // Bound protocol cleanup after interruptions and capture failures too.
  let closingProtocol = false;
  let protocolGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let expireProtocolGrace: () => void = () => {};
  const protocolGrace = new Promise<void>((resolve) => { expireProtocolGrace = resolve; });
  const armProtocolGrace = (): void => {
    if (closingProtocol) protocolGraceTimer ??= setTimeout(expireProtocolGrace, CLEANUP_GRACE_MS);
  };
  const onSignal = (): void => {
    if (signaled) return;
    signaled = true;
    noteSignaledRun();
    terminateRun();
    armProtocolGrace();
  };
  const abortCapture = (): void => {
    if (!captureFailed) terminateRun();
    captureFailed = true;
    giveUpReads();
  };

  let firstError: CapturedRunFailure | undefined;
  let firstCaptureError: unknown;
  let failureResult: RunResult | undefined;
  let completedResult: RunResult | undefined;
  const capture = async (
    stream: ReadableStream<Uint8Array>,
    streamName: "stdout" | "stderr"
  ): Promise<{ value?: string; error?: unknown }> => {
    try {
      return {
        value: await readBounded(
          stream,
          streamName,
          giveUp,
          streamName === "stdout" ? options.stdoutSink : undefined,
          () => ({ timedOut, aborted: captureFailed || signaled }),
          (output, ended) => {
            if (signaled || captureFailed) return;
            if (options.outputComplete) outputCompleted = options.outputComplete(streamName, output, ended);
            if (terminationStarted) return;
            if (streamName === "stderr" && (stopReason = stopScan(output)) !== null) terminateRun();
          }
        ),
      };
    } catch (error) {
      firstCaptureError ??= error;
      abortCapture();
      return { error };
    }
  };

  // Handlers and count before the spawn (review round 169): a signal before
  // the first process.on took the default action and left the child running.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  beginCapturedCommand(onSignal);
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const disarmTimeout = (): void => {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    timeoutTimer = null;
  };
  let spawned: Bun.Subprocess<SpawnStdin, "pipe", "pipe"> | undefined;
  try {
    spawned = withSpawnStdin(options, (stdin) => (options.scodeProbe ? spawnScodeProbe : spawnGuarded)(command, {
      cwd: options.cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin,
      env: options.env,
      detached: useProcessGroup,
    }));
    target = createTerminationTarget(spawned, useProcessGroup);
    timeoutTimer = setTimeout(() => {
      // Only the deadline can accept output from a still-running probe.
      // An already-exited leader keeps its status even if its pipes remain open.
      const leaderRunning = leaderExit === undefined &&
        spawned?.exitCode === null && spawned.signalCode === null;
      stoppingCompletedLeader = Boolean(options.outputComplete && leaderRunning &&
        outputCompleted && !terminationStarted && !signaled && !captureFailed);
      timedOut = stopReason === null && !stoppingCompletedLeader && (!options.outputComplete || leaderRunning);
      terminateRun();
    }, timeoutMs);
  } catch (error) {
    // Nothing before this point owns a child except the spawn itself: undo
    // the count and the handlers exactly once (the finally below never
    // ran), kill anything the spawn produced, and let the refusal
    // propagate.
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    spawned?.kill("SIGKILL");
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    endCapturedCommand(onSignal);
    throw error;
  }
  const proc = spawned;
  let stopCode = STDERR_STOP_EXIT_CODE;
  let knownStop: string | null = null;
  void options.stopWhen?.then((reason) => {
    knownStop = reason;
    if (reason === null || terminationStarted || leaderExit !== undefined) return;
    stopReason = reason;
    stopCode = 1;
    terminateRun();
  });
  const leaderExited = proc.exited.then((code) => {
    leaderExit = code;
    return code;
  });
  try {
    // Stdin failures after the spawn are the run's (rounds 64 to 67): see
    // process-stdin.ts for the rules.
    const stdin = trackStdinDelivery({
      exited: proc.exited,
      superseded: () => captureFailed || timedOut || signaled,
      abort: abortCapture,
    });
    const trackStdin = stdin.track;
    try {
      // The plain path's stdin carrier — one shot, or the repeating
      // decline feeder an always-decline harness needs (review round
      // 153) — lives beside its repeater in process-stdin-repeat.ts.
      const pipe = typeof proc.stdin === "object" ? proc.stdin : undefined; // absent for the file carrier
      if (pipe) writeRunStdin(options, { stdin: pipe, exited: proc.exited }, trackStdin);
      options.stdoutSink?.start?.(
        (line) => { if (pipe) stdin.attempt(() => pipe.write(line)); },
        () => { if (pipe) stdin.attempt(() => pipe.end()); },
        () => { protocolAborted = true; abortCapture(); },
        options.cwd
      );
    } catch (error) {
      // The child is live when the write or start() throws: it gets the
      // termination a signal gets, then the run fails.
      abortCapture();
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
      await Promise.race([proc.exited, exitGiveUp]);
      throw new CapturedRunFailure(error);
    }
    const [stdoutResult, stderrResult, exitCode] = await Promise.all([
      capture(proc.stdout as ReadableStream<Uint8Array>, "stdout"),
      capture(proc.stderr as ReadableStream<Uint8Array>, "stderr"),
      // Record the leader independently of the pipes; abandonment still
      // bounds the wait when Bun retains its exit promise with inherited I/O.
      Promise.race([leaderExited, exitGiveUp.then(() => TIMEOUT_EXIT_CODE)]),
    ]);
    // Disarm before stdin settlement so its deadline cannot recast an exit.
    disarmTimeout();
    // Bound stdin settlement too: a descendant can retain its read end.
    let stdinOrphan = false;
    let giveUpStdin: () => void = () => {};
    const stdinGiveUp = new Promise<void>((resolve) => { giveUpStdin = resolve; });
    const stdinGiveUpTimer = setTimeout(() => {
      stdinOrphan = true;
      giveUpStdin();
    }, PIPE_GIVE_UP_MS);
    try {
      await Promise.race([stdin.settled(), exitGiveUp, stdinGiveUp]);
    } finally {
      clearTimeout(stdinGiveUpTimer);
    }

    // A stdin failure that came first is the diagnosis.
    if (stdin.failed()) throw new CapturedRunFailure(stdin.error());
    const captureError = firstCaptureError;
    if (captureError instanceof OutputLimitError) {
      // The failure result keeps each stream's own partial output (process-capture.ts).
      const failure = captureLimitFailure(captureError, stdoutResult, stderrResult);
      firstError = new CapturedRunFailure(captureError);
      return failureResult = failure;
    }
    if (captureError) {
      // The marker tells the launch path that the command ran: its failure receipt depends on it.
      throw new CapturedRunFailure(captureError);
    }

    const abandonedNote = pipesAbandoned
      ? "Note: a process out of the runner's reach kept the output open after " +
        "the timeout; it may still be running\n"
      : "";
    // The input twin of that note: the child is done, a write of its input
    // never settled, and the give-up above returned the run anyway.
    const stdinOrphanNote = stdinOrphan
      ? "Note: a process out of the runner's reach kept the input open after " +
        "the child exited; it may still be running\n"
      : "";
    // The diagnostic starts its own line: a child whose last stderr line
    // had no newline would otherwise share it (review round 265).
    const captured = stderrResult.value ?? "";
    if (options.stopWhen && stopReason === null && !timedOut && !signaled) {
      stopReason = await lateReason(options.stopWhen);
      if (stopReason !== null) stopCode = 1;
    }
    const separated = captured === "" || captured.endsWith("\n") ? captured : `${captured}\n`;
    const leaderCode = leaderExit ?? exitCode;
    const probeSucceeded = stoppingCompletedLeader && !signaled;
    // A probe can answer and exit while the deadline's signals are on their way: that is no timeout.
    if (timedOut && options.outputComplete && outputCompleted && leaderExit === 0) timedOut = false;
    const result = {
      stdout: stdoutResult.value ?? "",
      stderr: timedOut
        ? `${separated}${timeoutDiagnostic(options.statedTimeoutMs ?? timeoutMs)}${abandonedNote}${stdinOrphanNote}`
        : signaled
          ? `${separated}Error: agent interrupted by a signal\n`
          : stopReason !== null ? `${separated}${stopReason}\n`
          : stdinOrphan
            ? `${separated}${stdinOrphanNote}`
            : captured,
      exitCode: timedOut ? TIMEOUT_EXIT_CODE : signaled ? SIGNAL_EXIT_CODE
        : stopReason !== null ? stopCode : probeSucceeded ? 0 : leaderCode,
      success: !timedOut && !signaled && stopReason === null && (leaderCode === 0 || probeSucceeded),
      ...(timedOut ? { timedOut: true as const } : {}),
      ...(probeSucceeded ? { stoppedAfterOutput: true as const } : {}),
    };
    if (timedOut) {
      firstError = new CapturedRunFailure(`agent timed out after ${options.statedTimeoutMs ?? timeoutMs}ms`);
      failureResult = result;
    }
    completedResult = result;
    return result;
  } catch (error) {
    firstError = error instanceof CapturedRunFailure ? error : new CapturedRunFailure(error);
    throw firstError;
  } finally {
    cleanupStarted = true;
    disarmTimeout();
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (giveUpTimer) clearTimeout(giveUpTimer);
    // Give descendants their remaining grace, then kill the whole group.
    if (terminationStarted) {
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
      treeEnded = true;
    }
    // Protocol cleanup can fail (a full recording disk). A protocol abort's diagnosis is never replaced.
    firstError ??= protocolAborted ? new CapturedRunFailure("protocol capture aborted") : undefined;
    let cleanupNote: string | undefined;
    try {
      closingProtocol = true;
      // Every close is bounded, a normal exit's too: the run timeout is cleared by now (review round 322).
      armProtocolGrace();
      const closed = (async () => { await options.stdoutSink?.closeProtocol?.(); return true; })();
      if (!(await Promise.race([closed, protocolGrace.then(() => false)]))) {
        throw new Error("protocol cleanup remains incomplete after the cleanup grace");
      }
    } catch (error) {
      const note = `cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
      cleanupNote = note;
      const retained = failureResult ?? completedResult;
      if (retained) retained.stderr += `${retained.stderr && !retained.stderr.endsWith("\n") ? "\n" : ""}Note: ${note}\n`;
      if (firstError) firstError.message += `; ${note}`;
      else if (!retained) firstError = new CapturedRunFailure(error);
    } finally {
      closingProtocol = false;
      if (protocolGraceTimer) clearTimeout(protocolGraceTimer);
      failLate(completedResult, knownStop); // one that came while the run was closed
      if (signaled) {
        let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() => options.onSignaled?.()),
            new Promise<never>((_, reject) => {
              cleanupDeadline = setTimeout(() => reject(new Error(
                "adapter cleanup and interruption receipt remain incomplete after the signal cleanup grace"
              )), CLEANUP_GRACE_MS);
            }),
          ]);
        }
        catch (error) { console.error(`Note: cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
        finally { clearTimeout(cleanupDeadline); }
      }
      // Signals must remain handled through asynchronous recording finalization.
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
      endCapturedCommand(onSignal);
    }
    // Normal exit ends ownership too. A signal during protocol cleanup
    // may have armed a deadline since the earlier kill check.
    if (!treeEnded) {
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
    }
    if (terminationNote) {
      if (failureResult) failureResult.stderr += `Note: ${terminationNote}\n`;
      if (firstError) firstError.message += `; ${terminationNote}`;
      if (signaled) console.error(`Note: ${terminationNote}`);
    }
    if (signaled) {
      await exitSignaledRun({ cleanupNote, peerWaitMs: SIGNALED_PEER_WAIT_MS });
    }
    if (firstError && !failureResult) throw firstError;
    if (protocolAborted && !failureResult) throw new CapturedRunFailure("protocol capture aborted");
  }
}
