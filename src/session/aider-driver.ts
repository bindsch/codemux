/**
 * The aider session driver (design §4.7): turn-per-process with
 * codemux-owned state. Each caller input spawns one headless aider
 * process against the session's chat history file
 * (src/session/aider-session.ts), writes the canned negative responses,
 * and lets the process run to its exit; the state that carries across
 * turns is aider's own chat history — the transcript the next process
 * replays with --restore-chat-history before appending its exchange.
 *
 * aider's stdout is a human transcript, never a protocol: every line is
 * tier-1 unknown passthrough, raw preserved. The turn's verdict comes
 * from two codemux-side facts instead — the process's exit code, and the
 * chat history delta: the `#### ` section this exchange appended, with
 * the model's reply extracted from it (src/aider-history.ts). The
 * delta is read past a byte offset that advances with each turn, never
 * as the whole file — a session's history accumulates every exchange
 * for the session's whole life and outgrows any whole-file bound
 * (review D8, correctness 2). A history that cannot be read back
 * (symlink, truncation, an oversize turn) is an integrity failure: the
 * session's state is the file, so the session ends rather than
 * continue on state it cannot see.
 *
 * Identity is codemux-owned from the start: the session id is a minted
 * UUID, the record is written before anything spawns
 * (`recordBeforeSpawn`, the claude-family pattern), and session_started
 * is announced at run() start — no deferred identity, because nothing
 * about the id waits on the harness.
 *
 * Round al28 gives this lifecycle a shared state table
 * (src/session/turn-per-process.ts), written against kimi's rewrite.
 * Aider keeps its own implementation, split across a class chain with
 * this file's AiderSessionDriver at the head: aider-finalize.ts's
 * AiderDriverCore holds the shared state and the end path,
 * aider-turns.ts's AiderTurns adds the turn bookkeeping, and
 * aider-input.ts's AiderCallerInput adds the caller-side input
 * grammar; the driver itself owns the spawn and verdict paths and the
 * caller-facing edges. The FSM (declared once in AiderDriverCore) is the
 * caller-visible protocol grammar, and its ladder overlays the table:
 * `turn_active` spans the table's spawning and running, `shutting_down`
 * spans draining and ending, `ended` is ended — but the table's
 * invariants are this driver's too, and its DELIBERATE DIVERGENCES
 * section is the contract this file must not silently leave: aider
 * always awaits an in-flight spawn at the end (no abandon, no hold —
 * its end path has no deadline-vs-probe tension, and every child is
 * settled before done resolves), and its end exit code keeps the
 * monotone maximum over the end path, whose single reachable rung (a
 * late child that cannot take its canned negatives raises 1) is not the
 * interleaving pile that made the maximum wrong for kimi. A reader
 * reasoning about aider's interleavings should hold the table, then
 * those two divergences; nothing else here may disagree with either.
 */

import { providerHost } from "../call-log.js";
import { strictLaunchFailureExitCode } from "../sandbox-command.js";
import { HEADLESS_NEGATIVE_RESPONSES } from "../adapters/aider.js";
import {
  aiderHistorySizeBytes,
} from "../aider-history.js";
import {
  assertAiderHistoryForTurn,
  buildAiderSessionCommand,
  aiderSessionHermeticAssignments,
} from "./aider-session.js";
import { SessionOutputQueue } from "./completion.js";
import {
  codemuxFatalMessage,
  SESSION_SIGNAL_EXIT_CODE,
  type SessionFatal,
  type SessionProcess,
} from "./process.js";
import { lateChildRuns } from "./spawn-wait.js";
import {
  buildEvent,
  buildInputAck,
  buildSessionStarted,
  buildUnknownEvent,
  type InputRejectionReason,
} from "./protocol.js";
import { AiderCallerInput } from "./aider-input.js";
import { AiderAsk, aiderSessionAsks } from "./aider-ask.js";
import type { InputMessage } from "./protocol.js";
import type { SessionChildOutcome } from "./process.js";
import type { AiderDriverOptions } from "./aider-finalize.js";
import { prepareAiderSessionAnalytics } from "./aider-analytics.js";
import { prepareAiderSessionPrompt } from "./aider-prompt-file.js";
import { prepareAiderSessionModelSettings } from "./aider-model-settings.js";

export type { AiderDriverOptions } from "./aider-finalize.js";

type Timer = ReturnType<typeof setTimeout>;

export class AiderSessionDriver extends AiderCallerInput {
  private sessionTimer: Timer | null = null;
  /** The permission channel of a session at --auto low (aider-ask.ts); null where the turns keep the decline carrier. */
  private readonly asking: AiderAsk | null;

  constructor(options: AiderDriverOptions) {
    super();
    // Fail closed: a hermetic session without a private home would run
    // its turns against the operator's real HOME — the exact state
    // --hermetic exists to prevent — so the invariant is a constructor
    // refusal, not a default.
    if (options.hermetic && options.hermeticHome === undefined) {
      throw new Error("aider hermetic session requires hermeticHome");
    }
    this.options = options;
    this.done = new Promise<number>((resolve) => {
      this.resolveDone = resolve;
    });
    this.callLedger = {
      agent: "aider",
      model: options.model ?? null,
      modelAlias: options.modelAlias ?? null,
      provider: providerHost(options.providerBaseUrl),
      autonomy: options.autonomy,
      hermetic: options.hermetic,
      sandboxed: options.sandboxed,
      cwd: options.cwd,
    };
    this.out = new SessionOutputQueue(
      options.sink ?? defaultEventSink(),
      (failure) => {
        // Both failure classes end the session (§4.2); the diagnostic
        // rides stderr because the final events may not fit.
        if (failure.kind === "overflow") {
          console.error(
            `codemux: event output overran its bounds (${failure.events} events, ` +
              `${failure.bytes} bytes pending); ending the session`
          );
        } else {
          console.error(
            `codemux: event output failed (${failure.error instanceof Error ? failure.error.message : String(failure.error)}); ending the session`
          );
        }
        void this.finish("crash", 1);
      }
    );
    this.signals = this.stopEscalation.install(
      () => void this.finish("signal", SESSION_SIGNAL_EXIT_CODE),
      () => [this.turnProc]
    );
    this.asking = !aiderSessionAsks(options) ? null : new AiderAsk({
      cwd: options.cwd, permissionTimeoutMs: options.permissionTimeoutMs, settleMs: options.askSettleMs,
      emit: (build) => this.emit(build(++this.seq, this.options.sessionId)),
      ack: (inputSeq, ok, reason) => this.ack(inputSeq, ok, reason),
      line: (text) => this.handleHarnessLine(text),
      fatal: (fatal) => this.handleFatal(fatal),
      warn: (message) => this.emit(buildEvent(++this.seq, this.options.sessionId, "warning", null, { message })),
      open: () => !this.finished,
    });
  }

  /** The stdout hooks of an asking session's turn processes: the driver reads the bytes itself, because a question
   * of aider's ends without a newline (aider-ask.ts). Undefined where the shared line reader serves the turns. */
  harnessBytesHooks(): { onBytes(bytes: Uint8Array): void; onStdoutEnd(): void } | undefined {
    const asking = this.asking;
    return asking === null ? undefined : { onBytes: (bytes) => asking.bytes(bytes), onStdoutEnd: () => asking.end() };
  }

  protected override pendingPermissionIds(): Set<string> { return this.asking?.ids() ?? new Set(); }
  protected override decidePermission(inputSeq: number, message: Extract<InputMessage, { type: "permission_decision" }>): void {
    if (this.asking === null) this.ack(inputSeq, false, "unknown_request");
    else this.asking.decide(inputSeq, message);
  }
  /** An interrupt stops the turn's process: nothing pending can be answered after it. */
  protected override interruptTurn(): void { this.asking?.supersede(); super.interruptTurn(); }
  protected override completeTurn(outcome: SessionChildOutcome): void { this.asking?.supersede(); super.completeTurn(outcome); }

  /** The CLI's resume claim succeeded: this process owns the record from
   * now on, whether or not the session start is ever reached. */
  adoptResumeClaim(): void {
    this.resumeClaimed = true;
  }

  /** The main wait: resolves with codemux's exit code when the session
   * has fully ended. The history file is verified and sized once here —
   * the resume verification (an unreadable history fails the session
   * before any turn runs) and the consumed-byte baseline in one step,
   * with none of the transcript's content read: a session history grows
   * without bound, so codemux reads only each turn's bounded delta
   * (review D8, correctness 2). */
  async run(): Promise<number> {
    if (this.finished) return this.done;
    if (this.options.sessionTimeoutMs !== null) {
      this.sessionTimer = setTimeout(
        () => void this.finish("timeout", 1),
        this.options.sessionTimeoutMs
      );
      this.sessionTimer.unref?.();
    }
    const historySize = aiderHistorySizeBytes(this.options.historyPath);
    if (historySize === null) {
      this.emitError(
        true,
        "codemux",
        `the session history file cannot be read (${this.options.historyPath}); ` +
          (this.options.resume
            ? "the resumed conversation is not recoverable"
            : "the session cannot continue")
      );
      void this.finish("crash", 1);
      return this.done;
    }
    this.consumedBytes = historySize;
    if (this.fsm.state === "starting") {
      // Codemux owns the identity: the session exists now, not at some
      // harness fact. (A user line that arrived first warmed the FSM up
      // without the announcement — this branch is the one place it is
      // emitted.)
      const error = this.fsm.transition({ kind: "session_started" });
      if (error !== null) {
        this.emitError(true, "codemux", error.message);
        void this.finish("crash", 1);
        return this.done;
      }
      this.announceSessionStarted();
    }
    return this.done;
  }

  /** One line from the open turn process's stdout. Never parsed —
   * aider's stdout is a human transcript, so every line is tier-1
   * unknown passthrough, raw preserved (§4.2). */
  handleHarnessLine(line: string): void {
    if (this.settled) return;
    this.emit(buildUnknownEvent(++this.seq, this.options.sessionId, line));
  }

  /** A tier-3 fatal from the process layer (non-UTF-8, line overflow). */
  handleFatal(fatal: SessionFatal): void {
    if (this.settled) return;
    if ("error" in fatal) {
      console.error(`codemux: ${codemuxFatalMessage(fatal)}`, fatal.error);
      this.emitError(true, "codemux", codemuxFatalMessage(fatal));
      void this.finish("crash", 1);
      return;
    }
    this.emitError(
      true,
      "harness",
      `unusable harness output (${fatal.kind}, ${fatal.bytes} bytes): ${fatal.excerpt}`
    );
    void this.finish("crash", 1);
  }

  dispose(): void {
    this.signals.dispose();
    this.clearTimers();
  }

  // --- turns ---------------------------------------------------------------
  /** Spawn the turn's process and prime its stdin with the repeating
   * decline carrier: aider treats EOF as acceptance, so while the child
   * lives every stdin read answers no, never EOF (review round 153). The
   * process's exit ends the turn. A finished driver returns before it
   * builds or spawns anything: the end path owns the child and the
   * verdict from the moment `finished` is set, so no turn may spawn
   * after it — the input path checks this after its emits (an outbound
   * bound breach ends the session synchronously there); this entry guard
   * is the backstop for every other caller. */
  protected async startTurn(text: string): Promise<void> {
    if (this.finished) return;
    // The history file is the session's whole state, and the sandboxed
    // child can write `~/.aider`: re-verify the ownership chain and the
    // file itself (regular, ours, 0600) before EVERY spawn. The
    // creation-time check and the post-turn O_NOFOLLOW read leave the
    // between-turns window where a planted symlink would be followed by
    // this turn's own aider process (review D7, security). A trip fails
    // the TURN, not the session: the caller saw why, and may end the
    // session deliberately.
    let analyticsPath: string;
    let modelSettingsPath: string | undefined;
    let promptPath: string;
    try {
      this.options.callerHome?.verify();
      assertAiderHistoryForTurn(this.options.historyPath);
      modelSettingsPath = prepareAiderSessionModelSettings(
        this.options.historyPath, this.options.maxOutputTokens, this.options.ownRouteLocal?.()
      );
      analyticsPath = prepareAiderSessionAnalytics(this.options.historyPath);
      promptPath = prepareAiderSessionPrompt(this.options.historyPath, text);
      this.turnAnalyticsReady = true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const turnId = this.fsm.activeTurn;
      if (turnId !== null) {
        this.emitError(
          false,
          "codemux",
          `the session's chat history failed its pre-turn check: ${detail}`
        );
        this.finishTurn(
          turnId,
          "failed",
          `the chat history file cannot be trusted for this turn (${detail})`
        );
      }
      return;
    }
    this.turnPrompt = text;
    this.asking?.reset();
    const argv = buildAiderSessionCommand({
      autonomy: this.options.autonomy,
      model: this.options.model,
      weakModel: this.options.weakModel,
      effort: this.options.effort,
      permissionPolicy: this.options.permissionPolicy,
      tools: this.options.tools,
      analyticsPath,
      modelSettingsPath,
      historyPath: this.options.historyPath,
      promptPath,
      start: this.options.runStart?.(),
      callerHome: this.options.callerHome,
      // A hermetic session wraps every turn in the run path's env(1)
      // HOME redirect (aider-session.ts); a plain session passes none
      // and the command runs bare.
      hermeticEnvAssignments:
        this.options.hermeticHome !== undefined
          ? aiderSessionHermeticAssignments(this.options.hermeticHome)
          : undefined,
    });
    let proc: SessionProcess;
    let spawn: Promise<SessionProcess> | null = null;
    try {
      spawn = this.options.spawnTurn(argv, () => this.turnSpawnAbandoned);
      this.turnSpawn = spawn;
      proc = await spawn;
    } catch (error) {
      // The end path owns the verdict once it began — and it awaited
      // this same spawn, so a rejection that lands after it began is
      // reported THERE (the graceful-end arm in finish, review round
      // 73); reporting it here too would only duplicate the fatal. A
      // spawn failure before any end is codemux's own failure to run
      // the turn.
      if (this.finished) return;
      this.emitError(
        true,
        "codemux",
        "could not spawn the aider turn process " +
          `(${error instanceof Error ? error.message : String(error)})`
      );
      void this.finish("crash", strictLaunchFailureExitCode(error));
      return;
    } finally {
      if (spawn !== null && this.turnSpawn === spawn) this.turnSpawn = null;
    }
    // An end that finished the driver while the spawn ran: the child
    // that arrived after the end must be stopped at once (review live4).
    // The end path, which awaited this same spawn, has normally already
    // stopped and settled it by now; requestStop is idempotent, so this
    // stays as the belt-and-suspenders arm. A GRACEFUL end (stdin-close,
    // shutdown) is the exception (review D11, correctness 2 1): it owes
    // this turn its run, primes the late child's stdin itself (see
    // finish), and this arm must not kill what that path is about to
    // run — unless that end already gave up on this spawn (review round
    // 110), when nothing is left that would run it.
    if (this.finished) {
      if (lateChildRuns(this.endReason, this.turnSpawnAbandoned)) return;
      // A second signal latched while the spawn ran: the tree SIGKILL it
      // asked for, not the stop with grace (stop-escalation.ts).
      if (!this.stopEscalation.escalateIfRequested(proc)) proc.requestStop();
      void proc.settled;
      return;
    }
    this.turnProc = proc;
    proc.exited.then((outcome) => {
      if (this.turnProc === proc) this.turnLeaderExited = true;
      void this.onTurnExited(proc, outcome);
    });
    if (this.turnInterrupted) {
      proc.requestStop();
      return;
    }
    // The repeating decline carrier (review round 153): aider reads EOF as
    // acceptance of its yes-default prompts, so while this child is alive
    // every read of its stdin returns a decline, never EOF (one canned
    // block ran out). The feeder itself stops on the child's exit.
    // An asking turn answers each question once, with the caller's decision (aider-ask.ts): its stdin stays open
    // and empty between questions, so no answer waits in the pipe for a later one.
    if (this.asking !== null) { this.asking.attach(proc); return; }
    const written = proc.repeatRawUntilExit(HEADLESS_NEGATIVE_RESPONSES);
    if (!written.ok) {
      if (!this.finished) {
        this.emitError(
          true,
          "codemux",
          `could not deliver the negative responses to the aider process (${written.reason ?? "unknown"})`
        );
        void this.finish("crash", 1);
      }
      proc.requestStop();
    }
  }

  // --- helpers ---------------------------------------------------------------
  /** Codemux-originated (raw null): the identity is the minted UUID, not
   * a harness fact. */
  private announceSessionStarted(): void {
    if (
      this.settled ||
      (this.options.registryPath !== null && !this.registryRecorded)
    ) {
      return;
    }
    this.emit(
      buildSessionStarted(++this.seq, this.options.sessionId, null, {
        agent: "aider",
        model: this.options.model ?? null,
        autonomy: this.options.autonomy,
        cwd: this.options.cwd,
        sandboxed: this.options.sandboxed,
        sandbox_trust: this.options.sandboxTrust,
        capabilities: this.capabilities,
        protocol: "codemux-live-session/1",
        // A hermetic session's private home — the session-keyed
        // directory the launcher opened settled (cli-drivers.ts), the
        // same spelling a --resume computes. A plain session has none:
        // the key is still present, null, as the protocol promises for
        // every agent.
        private_home: this.options.callerHome?.dir ?? this.options.hermeticHome ?? null,
        // aider's stdout is a human transcript that names the model in
        // prose only ("Main model: ...", 0.86.2) — no machine-readable
        // fact exists, so no served model is reported (design P5's
        // declared limitation).
        model_served: null,
        model_served_source: null,
        model_alias: this.options.modelAlias ?? null,
      })
    );
  }

  /** Queue one event line. The session's end events (the option) ride
   * the queue's terminal lane (round al32): session_ended and the fatals
   * that end the session reach the caller even when the ordinary bounds
   * refuse everything else, while turn_completed and the input acks are
   * ordinary entries that drop with the rest. Two terminal classes
   * (round al35, edges major 4): `terminal: true` is session_ended
   * alone, and `terminal: "fatal"` is a fatal, so the lane reserves its
   * last slot for the end event and a flood of fatals cannot take it.
   * The enqueue's boolean is deliberately ignored — a refused line has
   * already fired the queue's own failure callback, which starts the
   * crash end; a terminal line is refused only when its lane class is
   * full, and the overflow that reports starts the same end. */
  protected emit(line: string, options?: { terminal?: boolean | "fatal" }): void {
    this.out.enqueue(line, options);
  }

  protected ack(inputSeq: number, accepted: boolean, reason?: InputRejectionReason): void {
    this.emit(
      buildInputAck(++this.seq, this.options.sessionId, inputSeq, accepted, reason)
    );
  }

  protected emitError(
    fatal: boolean,
    source: "codemux" | "harness",
    message: string
  ): void {
    if (fatal && this.firstFatal === null) this.firstFatal = message;
    this.emit(
      buildEvent(++this.seq, this.options.sessionId, "error", null, {
        fatal,
        source,
        message,
      }),
      // A fatal rides the lane's fatal class (capped one slot short of
      // the lane), so the slot the end event needs survives a flood of
      // them (round al35, edges major 4).
      { terminal: fatal ? "fatal" : undefined }
    );
  }

  protected clearTimers(): void {
    this.asking?.supersede();
    this.clearTurnTimer();
    if (this.sessionTimer !== null) {
      clearTimeout(this.sessionTimer);
      this.sessionTimer = null;
    }
  }
}

/** The default event sink: one JSONL line per write on stdout. */
function defaultEventSink(): (line: string) => Promise<void> {
  return async (line: string): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(`${line}\n`, (error) => {
        if (error !== null && error !== undefined) reject(error);
        else resolve();
      });
    });
  };
}
