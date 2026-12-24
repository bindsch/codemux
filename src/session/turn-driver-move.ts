/**
 * The copy move of the shared turn engine: `--rebind-cwd` on a harness
 * whose own resume keeps the directory a session was created in and whose
 * only way to another directory is a copy: under a new id of its own
 * (Goose: `goose session export` and `goose session import`; Gemini), or
 * a new file codemux writes in the new directory's store under the same
 * id, where the harness has no copy command (Qwen: qwen-rebind.ts).
 *
 * Codemux never changes the content of an existing file of a harness's
 * session store. A move back to a directory the session was in before
 * always copies from the directory the record names: the older copy left
 * there is never resumed in its place (pi-rebind.ts, qwen-rebind.ts set
 * it aside under another name; Goose, Gemini and Kimi copy under a new
 * id). On Goose the harness exports
 * the session, codemux names the new directory in that exported document,
 * and the harness imports it, which creates a second session. The codemux
 * session id stays the one the caller holds; the native-session file
 * beside the registry (registry/native-ids.ts) maps it to the harness's id
 * for the copy, and every later turn and resume addresses the harness by
 * it. The registry record keeps its shape, which an older codemux reads.
 * The original session is left as it was.
 *
 * The claim that records the new directory first writes the old one to
 * the native-session file, and the driver replaces it with the new one in
 * the write that stores the copy's id. The move is pending while the two
 * directories differ: a move that fails, or a process that dies between
 * the import and that write, is made again by the next resume, with or
 * without the flag.
 */

import { strictLaunchFailureExitCode } from "../sandbox-command.js";
import { isCallerHarnessHome } from "./harness-home.js";
import { NATIVE_SESSION } from "./rebind-state.js";
import { updateRegistry } from "./registry/mutations.js";
import { isNativeSessionId, writeNativeSession } from "./registry/native-ids.js";
import { nativeSessionId } from "./scoped-id.js";
import type { SessionProcess } from "./process.js";
import { TurnDriverRecord } from "./turn-driver-record.js";
import type { TurnCommandInput, TurnProviderExtras } from "./turn-driver-types.js";

/** Runs one harness command of a move, launched as a turn's process is
 * (same environment, same sandbox). Resolves with its stdout; null when
 * the session ended or the caller interrupted meanwhile. A nonzero exit
 * throws. */
export type MoveRun = (step: string, argv: (input: TurnCommandInput) => string[]) => Promise<string | null>;

/** A profile's copy move: the harness's own commands that copy the session
 * into the new directory. Resolves with the id of the copy, or null when a
 * step resolved null. Throws when the copy cannot be made. */
export interface TurnCopyMove {
  copy(run: MoveRun, target: {
    sessionId: string; cwd: string; harnessHome: string;
    /** The directory the harness's session is in, when the claim read it. */
    from: string | null;
    /** A caller-owned home's directory. */
    callerHome?: string;
  }): Promise<string | null>;
}

export abstract class TurnDriverMove extends TurnDriverRecord {
  /** The harness's own id when a move changed it; null while the codemux
   * id still names the native session. */
  private movedNativeId: string | null = NATIVE_SESSION.id;
  private movePending = NATIVE_SESSION.movePending;
  private readonly moveFrom = NATIVE_SESSION.cwd ?? null;
  private moveLines: string[] | null = null;

  protected override nativeSessionId(): string | null {
    if (this.sessionId === null) return null;
    return this.movedNativeId ?? nativeSessionId(this.options.profile.agent, this.sessionId);
  }

  /** Whether the next turn starts with a move. Checked without an await:
   * a turn with nothing to move must reach its spawn in the same tick. */
  protected moveIsPending(): boolean {
    return this.movePending && this.options.profile.copyMove !== undefined && this.sessionId !== null;
  }

  /** Whether the session's recorded move is still to be made, for a
   * profile that makes it inside its own turn (Pi). */
  protected moveStillPending(): boolean {
    return this.movePending;
  }

  /** Make the pending move before the turn that follows it. Returns false
   * when the session ended instead (the fatal is already emitted). */
  protected async moveNativeSession(input: (extras: TurnProviderExtras) => TurnCommandInput): Promise<boolean> {
    const move = this.options.profile.copyMove;
    if (!this.movePending || move === undefined || this.sessionId === null) return true;
    const agent = this.options.profile.agent;
    try {
      const id = await move.copy((step, argv) => this.runMoveStep(step, (extras) => argv(input(extras))),
        { sessionId: this.nativeSessionId()!, cwd: this.options.cwd, harnessHome: this.options.harnessHome, from: this.moveFrom,
          ...(isCallerHarnessHome(this.options.privateHome) ? { callerHome: this.options.privateHome.dir } : {}) });
      if (id === null) return false;
      if (!isNativeSessionId(id)) throw new Error("the copy named no usable session id");
      // A copy under the session's own id (Qwen) records the directory only.
      const own = id === nativeSessionId(agent, this.sessionId);
      this.recordMovedId(own ? null : id);
      if (!own) this.movedNativeId = id;
      this.movePending = false;
      return true;
    } catch (error) {
      if (this.finished) return false;
      this.emitError(true, "codemux",
        `could not move the ${agent} session to ${this.options.cwd} (${error instanceof Error ? error.message : String(error)})`);
      void this.finish("crash", strictLaunchFailureExitCode(error));
      return false;
    }
  }

  /** One harness command of the move, launched as a turn's process is
   * (same environment, same sandbox). Resolves with its stdout, or null
   * when the session ended meanwhile or the caller interrupted the turn:
   * that turn completes as interrupted and the move stays pending. */
  private async runMoveStep(step: string, argv: (extras: TurnProviderExtras) => string[]): Promise<string | null> {
    const lines: string[] = this.moveLines = [];
    // The end path reads this flag: the spawn and the process it finds
    // are this command's, which takes no prompt and is not the turn.
    this.moveStepActive = true;
    try {
      return await this.runMoveCommand(step, argv, lines);
    } finally {
      this.moveStepActive = false;
    }
  }

  private async runMoveCommand(step: string, argv: (extras: TurnProviderExtras) => string[], lines: string[]): Promise<string | null> {
    const spawn = this.options.spawnTurn(argv, () => this.turnSpawnAbandoned);
    this.turnSpawn = spawn;
    let proc: SessionProcess;
    try {
      proc = await spawn;
    } finally {
      if (this.turnSpawn === spawn) this.turnSpawn = null;
    }
    if (this.finished || this.turnInterrupted) {
      proc.requestStop();
      const stopped = await proc.exited;
      await proc.settled;
      this.moveLines = null;
      if (!this.finished) this.completeTurn(stopped);
      return null;
    }
    // The end path and an interrupt stop this process like a turn's.
    this.turnProc = proc;
    proc.endInput();
    const outcome = await proc.exited;
    await proc.settled;
    this.moveLines = null;
    if (this.finished || this.settled) return null;
    if (this.turnInterrupted) { this.completeTurn(outcome); return null; }
    if (this.turnProc === proc) this.turnProc = null;
    if (outcome.code !== 0) {
      throw new Error(`the harness's session ${step} exited with ` +
        (outcome.code !== null ? `code ${outcome.code}` : `signal ${outcome.signal ?? "unknown"}`));
    }
    return lines.join("\n");
  }

  /** A stdout line of a move's command belongs to the move, never to the
   * turn's wire. True when the line was taken. */
  protected takeMoveLine(line: string): boolean {
    this.moveLines?.push(line);
    return this.moveLines !== null;
  }

  /** A turn that ran as a fork of the session (profile.forkedSessionId)
   * answered under a new id of the harness's own: later turns and resumes
   * address the harness by it. Returns false when the session ended
   * because the id could not be recorded. */
  protected adoptForkedTurn(stdout: string): boolean {
    const id = this.sessionId === null ? null : this.options.profile.forkedSessionId?.(stdout) ?? null;
    if (id === null || !isNativeSessionId(id) || id === this.nativeSessionId()) return true;
    try {
      this.recordMovedId(id);
    } catch (error) {
      if (this.finished) return false;
      this.emitError(true, "codemux", error instanceof Error ? error.message : String(error));
      void this.finish("crash", 1);
      return false;
    }
    this.movedNativeId = id;
    return true;
  }

  /** After a turn's process exited: a move the harness makes inside its
   * own turn (profile.moveLanded) is recorded once the new directory holds
   * the session. Until then it stays pending, so a turn that failed before
   * the fork, or a session that ended first, is moved by a later turn or
   * resume. A record that cannot be written leaves it pending too. */
  protected settleTurnMove(): void {
    const landed = this.options.profile.moveLanded;
    if (!this.movePending || landed === undefined || this.sessionId === null) return;
    try {
      if (!landed(this.sessionId, this.options.cwd)) return;
      this.recordMovedId(null);
    } catch {
      return;
    }
    this.movePending = false;
  }

  /** The copy's id (null: the harness kept its id) and the session's
   * directory, in one write of the native-session
   * file under the registry's lock; the registry itself is not rewritten.
   * A write that fails fails the move: an unrecorded copy would be lost to
   * the next resume, which would then run in the old directory. */
  private recordMovedId(id: string | null): void {
    const path = this.options.registryPath;
    if (path === null) return;
    const outcome = updateRegistry(path, (file) => {
      if (!file.sessions.some((candidate) => candidate.id === this.sessionId)) return "the session registry does not contain that session";
      return writeNativeSession(path, this.sessionId!, { ...(id === null ? {} : { native_id: id }), cwd: this.options.cwd },
        new Set(file.sessions.map((entry) => entry.id))) ?? false;
    }, "fail");
    if (!outcome.ok) throw new Error(`cannot record the moved session in the registry: ${outcome.error}`);
  }
}
