import { signalProcess } from "./process-signal.js";
export { signalProcess } from "./process-signal.js";
import { assertExecutablesUnchanged, type ExecutableCheck } from "./executable-security.js";
import { cancelUnreadPipes, captureLimitFailure, OutputLimitError, readBounded } from "./process-capture.js";
import { trackStdinDelivery } from "./process-stdin.js";
import { writeRunStdin } from "./process-stdin-repeat.js";
import { spawnWithRunStdin, type RunChild } from "./process-run-stdin.js";
import { joinStderr, recordStderrParts } from "./stderr-parts.js";
import { beginCapturedCommand, endCapturedCommand, neverSettles, noteSignaledRun, signalShutdownPending } from "./process-runner-signals.js";
export { hasActiveCapturedCommand, hasActiveSignalOwner } from "./process-runner-signals.js";
export { guardedWait } from "./process-guarded-wait.js";
export { MAX_CAPTURE_BYTES, OUTPUT_LIMIT_EXIT_CODE } from "./process-capture.js";
import { createTerminationTarget, waitForDescendantsGrace, type TerminationTarget } from "./process-tree.js";
import { spawnGuarded, spawnScodeProbe } from "./guarded-spawn.js";
import { signalTreeFromMemory, watchTree } from "./process-tree-watch.js";
import { precheckChildKeychainHomes } from "./darwin-keychain-home.js";
import type { RunResult } from "./types.js";
import { STDERR_STOP_EXIT_CODE, stderrStopObserver, type StderrStopRule } from "./process-stderr-stop.js";

export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_ARGV_PROMPT_BYTES = 32 * 1024;
export const MAX_RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;

// The termination timing constants, the signal exit code, and the signaled exit tail live in
// process-runner-exit.ts (split at the 500-line cap, review round 401, item 2); re-exported here.
export {
  BRIDGE_CLOSE_ABANDON_MS, FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS, SIGNAL_EXIT_CODE,
  bridgeCloseAbandonMs, forceKillDelayMs, pipeGiveUpMs,
} from "./process-runner-exit.js";
import {
  SIGNAL_EXIT_CODE, afterSinkEnd, awaitSignaledCleanup, capturedStderrParts, exitSignaledRun, forceKillDelayMs, leftoverOutputMs,
  pipeGiveUpMs, signaledPeerWaitMs, terminationBounds, waitForLeaderGrace,
} from "./process-runner-exit.js";

export const TIMEOUT_EXIT_CODE = 124;
const RUN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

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
   * `cwd` is the directory the child was spawned in, as the caller resolved it.
   * `stop` ends the child the way a timeout does; the run keeps its output and fails on the child's exit code. */
  start?(write: (line: string) => void, end: () => void, abort: () => void, cwd?: string, stop?: () => void): void;
  closeProtocol?(): void | Promise<void>;
  completeAfterEndMs?: number; failedAfterEndMs?: number; // end() was the sink's last act: see afterSinkEnd in process-runner-exit.ts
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
  /** The adapter's `stdinNeedsPipe`: a FIFO stdin (process-stdin-fifo.ts). */
  stdinFifo?: boolean;
  /** The adapter's `stdinFromFile`: stdin is an unnamed regular file holding `stdinInput`
   * (process-stdin-file.ts). process-run-stdin.ts picks between the file, the FIFO and the pipe. */
  stdinFile?: boolean;
  timeoutMs?: number;
  /** SIGTERM-to-SIGKILL interval when longer than FORCE_KILL_DELAY_MS (src/claude-shared-login.ts). */
  terminationGraceMs?: number;
  /** Consumes stdout incrementally instead of capturing it whole; stderr is
   * captured normally either way. */
  stdoutSink?: StdoutSink;
  /** One-shot probes only: complete stdout permits success at the deadline. */
  outputComplete?: (stream: "stdout" | "stderr", output: string, ended: boolean) => boolean;
  /** Shown the child's stderr line by line (stderrStopScanner); a reason stops
   * this run's own process group and fails the run with it (process-stderr-stop.ts). */
  stderrStop?: StderrStopRule;
  /** Called when a signal to codemux stops the run, right before the
   * runner exits 143. Await adapter cleanup and write the call receipt,
   * since the launch path never resumes. Rejections and waits beyond
   * FORCE_KILL_DELAY_MS are reported without replacing the signal exit. */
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
    command.length === 0 ||
    typeof command[0] !== "string" ||
    command[0].length === 0 ||
    command.some(
      (argument) => typeof argument !== "string" || argument.includes("\0")
    )
  ) {
    throw new Error("command must contain non-NUL string arguments");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  validateTimeout(timeoutMs);
  if (options.outputComplete && options.stdoutSink) throw new Error("outputComplete cannot be combined with stdoutSink");
  // A signaled command is still terminating its tree and exits codemux
  // when it has: a child started now would outlive that exit in its own
  // process group, so nothing starts (review round 169).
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
  // A Ctrl-C or SIGTERM aimed at codemux is forwarded to the child's whole
  // process group and the run completes normally, so exit handlers (a
  // hermetic home's cleanup) still see the child gone.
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
  // Null until the spawn returned. No handler can run inside the
  // synchronous stretch that installs it and spawns, but the handler
  // checks anyway, so the type says what the code does (review round 169).
  let target: TerminationTarget | null = null;
  let terminationStarted = false;
  // Set when the tree is stopped after the leader's own exit: the run keeps the leader's status.
  let leftoverStopped = false;
  let reapingBounds: ReturnType<typeof terminationBounds> | undefined;
  const terminateRun = (protocol = true, fromMemory = false): void => {
    if (target === null) return;
    const tree = target;
    // A signal during protocol cleanup still terminates the protocol and
    // records interruption. No tree timer is armed in that window:
    // the finally block waits for this deadline and kills the tree after
    // the bounded protocol close. Earlier termination arms the timers below.
    const firstTermination = !terminationStarted;
    terminationStarted = true;
    const armReaping = (): void => {
      for (const timer of [forceKillTimer, giveUpTimer]) if (timer) clearTimeout(timer);
      // One read per termination: the deadline, the SIGKILL timer and the pipe give-up agree, also when armed again below.
      const { forceKillMs, giveUpMs } = reapingBounds ??= terminationBounds(undefined, options.terminationGraceMs);
      forceKillDeadline = performance.now() + forceKillMs;
      if (cleanupStarted) return;
      forceKillTimer = setTimeout(() => signalProcess(tree, "SIGKILL", "tree"), forceKillMs);
      giveUpTimer = setTimeout(() => { pipesAbandoned = true; giveUpReads(); giveUpExit(); tree.proc.unref?.(); }, giveUpMs); // a child still there must not keep codemux running
    };
    // Arm forced reaping before protocol code can throw; the server gets
    // SIGTERM before the harness, so it stops accepting work first.
    if (firstTermination) armReaping();
    try { if (protocol) options.stdoutSink?.terminateProtocol?.({ timedOut }); }
    catch (error) {
      terminationNote ??= `protocol termination failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!firstTermination) return;
    // A stop the sink asked for (a spend limit) does not wait for a table read: src/process-tree-watch.ts.
    try { if (fromMemory) signalTreeFromMemory(tree, "SIGTERM"); else signalProcess(tree, "SIGTERM", "tree"); }
    // Armed again: the grace is measured from the SIGTERM, after the table read inside it (seconds on a
    // loaded macOS host). The clock started above left the tree no grace and abandoned its pipes.
    finally { armReaping(); }
  };
  // Bound protocol cleanup after interruptions and capture failures too.
  let closingProtocol = false;
  let protocolGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let expireProtocolGrace: () => void = () => {};
  const protocolGrace = new Promise<void>((resolve) => { expireProtocolGrace = resolve; });
  const armProtocolGrace = (): void => {
    if (closingProtocol) protocolGraceTimer ??= setTimeout(expireProtocolGrace, forceKillDelayMs());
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
            if (terminationStarted || signaled || captureFailed) return;
            if (options.outputComplete) outputCompleted = options.outputComplete(streamName, output, ended);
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

  // Handlers and count before the spawn (review round 169): until the
  // first process.on there is no handler at the operating-system level,
  // so a signal in that window took the default action and left the
  // detached child running, and the private-directory handlers saw zero
  // active commands and exited codemux for it.
  for (const name of RUN_SIGNALS) process.on(name, onSignal);
  beginCapturedCommand(onSignal);
  const releaseSignals = (): void => { for (const name of RUN_SIGNALS) process.off(name, onSignal); endCapturedCommand(onSignal); };
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null, leftoverTimer: ReturnType<typeof setTimeout> | null = null;
  let disarmed = false; // set when the captures finish: no pipe is left to wait for, so the leftover timer goes too (review a35)
  const disarmTimeout = (): void => {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (leftoverTimer !== null) clearTimeout(leftoverTimer);
    timeoutTimer = null; disarmed = true;
  };
  let spawned: RunChild | undefined;
  let stdinSink: ReturnType<typeof spawnWithRunStdin>["sink"], abandonStdin: () => void = () => {}, endTreeWatch: () => void = () => {};
  try {
    const run = spawnWithRunStdin(options, (stdin) => (options.scodeProbe ? spawnScodeProbe : spawnGuarded)(command, {
      cwd: options.cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin,
      env: options.env,
      detached: useProcessGroup,
    }));
    spawned = run.proc; stdinSink = run.sink; abandonStdin = run.abandon;
    target = createTerminationTarget(spawned, useProcessGroup);
    if (options.stdoutSink?.start) endTreeWatch = watchTree(target); // a sink can stop the run: keep its tree remembered
    timeoutTimer = setTimeout(() => {
      // Only the deadline can accept output from a still-running probe.
      // An already-exited leader keeps its status even if its pipes remain
      // open, with or without `outputComplete` (review a30): the tree is
      // stopped and the run is not a timeout.
      const leaderRunning = leaderExit === undefined &&
        spawned?.exitCode == null && spawned?.signalCode == null;
      if (terminationStarted) return; // a stop is under way with its own bounds (an abort, a sink's stop, a signal, a completed run): its cause stays the diagnosis
      stoppingCompletedLeader = Boolean(options.outputComplete && leaderRunning &&
        outputCompleted && !terminationStarted && !signaled && !captureFailed);
      timedOut = stopReason === null && !stoppingCompletedLeader && leaderRunning;
      if (!leaderRunning && !terminationStarted) leftoverStopped = true;
      terminateRun();
    }, timeoutMs);
  } catch (error) {
    // Nothing before this point owns a child except the spawn itself: undo
    // the count and the handlers exactly once (the finally below never
    // ran), kill anything the spawn produced, and let the refusal
    // propagate.
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    abandonStdin();
    spawned?.kill("SIGKILL");
    releaseSignals();
    throw error;
  }
  const proc = spawned, childStdin = stdinSink; // no writer when the file carries the input
  const leaderExited = proc.exited.then((code) => {
    leaderExit = code;
    if (disarmed) return code;
    // A process the leader left running may hold a captured pipe open. It
    // gets leftoverOutputMs(); then the tree is stopped (SIGTERM, the
    // grace, SIGKILL, the pipe give-up) and the run keeps this exit status.
    // The protocol sink is left to its own close in the cleanup below.
    leftoverTimer = setTimeout(() => {
      if (cleanupStarted || terminationStarted || signaled || captureFailed) return;
      leftoverStopped = true;
      terminateRun(false);
    }, leftoverOutputMs());
    return code;
  });
  try {
    // Stdin failures after the spawn are the run's (rounds 64 to 67): see
    // process-stdin.ts for the rules.
    const stdin = trackStdinDelivery({
      exited: proc.exited,
      superseded: () => terminationStarted || captureFailed || timedOut || signaled, // a pipe the runner's own stop broke is not the run's failure
      abort: abortCapture,
    });
    const trackStdin = stdin.track;
    try {
      // The plain path's stdin carrier — one shot, or the repeating
      // decline feeder an always-decline harness needs (review round
      // 153) — lives beside its repeater in process-stdin-repeat.ts.
      if (childStdin) writeRunStdin(options, { stdin: childStdin, exited: proc.exited }, trackStdin);
      options.stdoutSink?.start?.(
        (line) => { if (childStdin) stdin.attempt(() => childStdin.write(line)); },
        () => { if (childStdin) stdin.attempt(() => childStdin.end()); afterSinkEnd(options.stdoutSink, (completed) => { if (!cleanupStarted && !terminationStarted && !signaled && !captureFailed) { stoppingCompletedLeader = completed && (leaderExit ?? 0) === 0; terminateRun(); } }); },
        () => { protocolAborted = true; abortCapture(); },
        options.cwd, () => { if (!cleanupStarted && !terminationStarted && !signaled && !captureFailed) terminateRun(true, true); });
    } catch (error) {
      // The child is live when the write or start() throws: the same
      // termination a signal gets (SIGTERM, the promised grace, a
      // tree-wide SIGKILL), wait for the exit, then fail the run.
      abortCapture();
      await waitForLeaderGrace(proc.exited, forceKillDeadline); // the descendant wait below does not watch the leader
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
      await Promise.race([proc.exited, exitGiveUp]);
      cancelUnreadPipes(proc.stdout, proc.stderr); // no capture ever read them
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
    const stdinGiveUpTimer = setTimeout(() => { stdinOrphan = true; giveUpStdin(); }, pipeGiveUpMs());
    try {
      await Promise.race([stdin.settled(), exitGiveUp, stdinGiveUp]);
    } finally {
      clearTimeout(stdinGiveUpTimer);
    }

    // A stdin failure that came first is the diagnosis.
    if (stdin.failed()) throw new CapturedRunFailure(stdin.error());
    const captureError = firstCaptureError;
    if (captureError instanceof OutputLimitError) {
      // Both streams can fail past the limit in one run; the failure
      // result keeps each stream's own partial output (process-capture.ts).
      const failure = captureLimitFailure(captureError, stdoutResult, stderrResult);
      firstError = new CapturedRunFailure(captureError);
      return failureResult = failure;
    }
    if (captureError) {
      // The command ran and a stream failed to capture: the marker carries
      // that fact to the launch path, whose failure receipt depends on it
      // (review ul8).
      throw new CapturedRunFailure(captureError);
    }

    const leaderCode = leaderExit ?? exitCode;
    const probeSucceeded = stoppingCompletedLeader && !signaled;
    const stderrParts = capturedStderrParts(stderrResult.value ?? "", { timedOut, signaled, timeoutMs, stopReason, pipesAbandoned, stdinOrphan, leftoverStopped: leftoverStopped && !options.outputComplete }); // a probe's stderr is its answer: no note
    const result = {
      stdout: stdoutResult.value ?? "",
      stderr: joinStderr(stderrParts),
      exitCode: timedOut ? TIMEOUT_EXIT_CODE : signaled ? SIGNAL_EXIT_CODE
        : stopReason !== null ? STDERR_STOP_EXIT_CODE : probeSucceeded ? 0 : leaderCode,
      success: !timedOut && !signaled && stopReason === null && (leaderCode === 0 || probeSucceeded),
      ...(timedOut ? { timedOut: true as const } : {}),
      ...(probeSucceeded ? { stoppedAfterOutput: true as const } : {}),
    };
    recordStderrParts(result, stderrParts);
    if (timedOut) {
      firstError = new CapturedRunFailure(`agent timed out after ${timeoutMs}ms`);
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
    endTreeWatch();
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (giveUpTimer) clearTimeout(giveUpTimer);
    // Give descendants their remaining grace, then kill the whole group.
    if (terminationStarted) {
      await waitForDescendantsGrace(target, forceKillDeadline);
      signalProcess(target, "SIGKILL", "tree");
      treeEnded = true;
    }
    // Protocol cleanup can fail (a full recording disk): the runner's own
    // timers are cleared first. A protocol abort's diagnosis is never replaced.
    firstError ??= protocolAborted ? new CapturedRunFailure("protocol capture aborted") : undefined;
    let cleanupNote: string | undefined;
    try {
      closingProtocol = true;
      // Every close is bounded, a normal exit's too: the run timeout is
      // cleared by now, so a protocol close that never settled after a
      // clean exit held the command open forever (review round 322).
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
      if (signaled) await awaitSignaledCleanup(options.onSignaled);
      // Normal exit ends ownership too. A signal during protocol cleanup
      // may have armed a deadline since the earlier kill check.
      try {
        if (!treeEnded) {
          await waitForDescendantsGrace(target, forceKillDeadline);
          signalProcess(target, "SIGKILL", "tree");
        }
      } finally {
        // Signals stay handled through recording finalization and this last wait: a second
        // signal with no handler would end codemux before the SIGKILL above (review a32).
        releaseSignals();
      }
    }
    if (terminationNote) {
      if (failureResult) failureResult.stderr += `Note: ${terminationNote}\n`;
      if (firstError) firstError.message += `; ${terminationNote}`;
      if (signaled) console.error(`Note: ${terminationNote}`);
    }
    if (signaled) {
      await exitSignaledRun({ cleanupNote, peerWaitMs: signaledPeerWaitMs(options.terminationGraceMs) });
    }
    if (firstError && !failureResult) throw firstError;
    if (protocolAborted && !failureResult) throw new CapturedRunFailure("protocol capture aborted");
  }
}
