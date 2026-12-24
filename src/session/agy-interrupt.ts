/**
 * Interrupt for agy sessions. agy's stream input loop accepts user events
 * only and has no cancel frame (agy-session.ts), so a caller interrupt or
 * `--turn-timeout` stops the session's process and starts another one on
 * the same conversation (`--conversation=<id>`), the way the one-process-
 * per-turn harnesses interrupt. The turn completes as `interrupted` once
 * the new process is attached, so the next user line always has a process
 * to go to. Work in flight is lost with the stopped process.
 *
 * The conversation id comes from the session's adopted id, or, on a first
 * turn that has no result yet, from the `init` event agy prints when a
 * turn starts. A turn stopped before either named a conversation ends the
 * session: nothing could resume it.
 */

import { appendSessionTurnCallRecord } from "../call-log.js";
import { emptyUsage } from "../result-envelope.js";
import { AGY_CONVERSATION_ID_PATTERN, agyResumeArgv } from "./agy-session.js";
import { AgyFinalize } from "./agy-finalize.js";
import { buildEvent } from "./protocol.js";
import type { SessionProcess } from "./process.js";
import { INTERRUPTED_REASON } from "./turn-cleanup.js";

type Timer = ReturnType<typeof setTimeout>;

export abstract class AgyInterrupt extends AgyFinalize {
  /** True from the stop request until the new process is attached. */
  protected interrupting = false;
  /** The conversation the latest `init` event named. */
  private initConversationId: string | null = null;
  private respawn: ((conversationId: string) => Promise<SessionProcess>) | null = null;
  private turnTimer: Timer | null = null;
  /** The restart an interrupt began, until it attached its process or gave up. */
  private restart: Promise<SessionProcess | null> | null = null;

  /** The launcher's spawn, bound to this session's environment and
   * sandbox, for the process that follows an interrupt. `validate` is the
   * adapter's launch validation, run before every such process (review 9
   * S2): the stopped turn may have written execution configuration the
   * session's start would have refused (`.agents/hooks.json`,
   * `.agents/plugins/`), and the new process would load it. A refusal
   * ends the session with the refusal's message. */
  setRespawn(argv: readonly string[], spawn: (command: string[]) => Promise<SessionProcess>, validate: () => void): void {
    this.respawn = async (conversationId) => {
      validate();
      return spawn(agyResumeArgv(argv, conversationId));
    };
  }

  /** Reads the conversation id off an `init` event; every other line is
   * left to the parser. */
  protected noteInitLine(line: string): void {
    if (!line.includes('"init"')) return;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const id = event["event"] === "init" ? event["conversation_id"] : undefined;
      if (typeof id === "string" && AGY_CONVERSATION_ID_PATTERN.test(id)) this.initConversationId = id;
    } catch { /* the parser reports an unusable line */ }
  }

  protected armTurnTimer(): void {
    const limit = this.options.turnTimeoutMs;
    if (limit === null || limit === undefined || this.finished) return;
    this.turnTimer = setTimeout(() => this.interruptTurn(), limit);
    this.turnTimer.unref?.();
  }

  protected disarmTurnTimer(): void {
    if (this.turnTimer !== null) clearTimeout(this.turnTimer);
    this.turnTimer = null;
  }

  protected override clearTimers(): void {
    this.disarmTurnTimer();
    super.clearTimers();
  }

  /** Stop the open turn's process and continue the conversation in a new
   * one. A no-op without an open turn or while a stop is under way. */
  protected interruptTurn(): void {
    const proc = this.proc;
    if (this.fsm.state !== "turn_active" || this.finished || this.interrupting || proc === null) return;
    this.interrupting = true;
    this.disarmTurnTimer();
    this.expectedExit = proc;
    proc.requestStop();
    this.restart = this.restartAfterStop(proc);
  }

  /** An end path that begins during a restart waits for it, so the home
   * settlement, the record release and `session_ended` never run beside
   * a process that is still starting. It then drains the new process when
   * one started, else the stopped one. The new process becomes `proc` on
   * arrival, so a second signal reaches it. */
  protected override restartedChild(): Promise<SessionProcess | null> | null {
    const restart = this.restart;
    if (restart === null) return null;
    const stopped = this.proc;
    return restart.then((next) => {
      if (next === null) return stopped;
      this.proc = next;
      this.stopEscalation.escalateIfRequested(next);
      return next;
    });
  }

  /** Resolves to the process it started and did not attach, because the
   * end path began meanwhile; else to null. */
  private async restartAfterStop(stopped: SessionProcess): Promise<SessionProcess | null> {
    await stopped.exited;
    await stopped.settled;
    if (this.finished) return null; // the end path owns the ending
    const id = this.conversationId ?? this.initConversationId;
    if (id === null || this.respawn === null) {
      this.restart = null;
      this.emitError(true, "harness",
        "the interrupted turn named no conversation id, so the session cannot continue");
      void this.finish("crash", 1);
      return null;
    }
    let next: SessionProcess;
    try {
      next = await this.respawn(id);
    } catch (error) {
      if (this.finished) return null;
      this.restart = null;
      this.emitError(true, "codemux",
        `could not restart the agy process after the interrupt (${error instanceof Error ? error.message : String(error)})`);
      void this.finish("crash", 1);
      return null;
    }
    // The session ended while the process was being born: the end path
    // waits for this answer and drains the process (restartedChild).
    if (this.finished) return next;
    this.restart = null;
    this.proc = next;
    this.watchExit(next);
    this.interrupting = false;
    if (this.conversationId === null) {
      // A first turn stopped before its result: the init event's id is the
      // session's identity from here on.
      this.harnessConfirmed = true;
      this.conversationId = id;
      this.announceSessionStarted();
      if (this.settled) return null;
    }
    // A result that won the race with the stop already completed the turn.
    if (this.fsm.state === "turn_active") this.completeInterruptedTurn();
    return null;
  }

  private completeInterruptedTurn(): void {
    const turnId = this.fsm.activeTurn;
    const error = this.fsm.transition({ kind: "turn_completed", turnId: turnId ?? "none" });
    if (error !== null) {
      this.emitError(true, "harness", error.message);
      void this.finish("crash", 1);
      return;
    }
    const usage = emptyUsage();
    const completion = this.out.completeTurn(turnId, "interrupted", INTERRUPTED_REASON);
    this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "turn_completed", null, {
      turn_id: turnId,
      ...completion,
      usage,
      model_served: null,
      model_served_source: null,
      model_alias: this.options.modelAlias ?? null,
    }));
    appendSessionTurnCallRecord(this.callLedger, this.ledgerSessionId(), turnId ?? "none",
      this.turnStartedAt.get(turnId ?? "") ?? Date.now(), completion.finish, usage, null);
    this.turnStartedAt.delete(turnId ?? "");
  }
}
