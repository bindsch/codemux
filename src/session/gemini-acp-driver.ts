/** Gemini ACP turns reuse the shared process, registry, home, and end path.
 * Native newSession mints the identity; later turns load it. EOF after the
 * prompt response closes ACP (gemini-LUNNHKPJ.js:16415, 0.60.0, 2026-11-09). */
import { AnswerCollector, assembleAnswer } from "../answer-complete.js";
import { appendSessionTurnCallRecord } from "../call-log.js";
import { emptyUsage } from "../result-envelope.js";
import { reportedTokenCount, safeTokenSum } from "../result-envelope/common.js";
import { buildEvent, buildInputAck, parseInputLine } from "./protocol.js";
import type { SessionChildOutcome, SessionProcess } from "./process.js";
import { TurnAgentSessionDriver } from "./turn-driver.js";
import type { TurnAgentDriverOptions, TurnAgentProfile } from "./turn-driver-types.js";
import { GEMINI_DRIVER_PROFILE } from "./gemini-driver.js";
import type { GeminiTurnSettings } from "./gemini-settings.js";
import { buildGeminiAcpCommand, GeminiAcpTransport } from "./gemini-acp.js";
import { acpPermissionSubject, CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import { addUsage } from "./usage.js";
import { join } from "node:path";
import { readGeminiAcpTranscript, geminiAcpTranscriptUsage } from "./gemini-acp-usage.js";
import { GEMINI_SESSION_ID_PATTERN } from "./gemini-session.js";
import { rpcPromptDeliverable } from "./rpc-prompt-bounds.js";
import { geminiLoadDelayMs, geminiLoadRefusal, geminiReplayUpdateCount, geminiSessionFiles } from "./gemini-store-guard.js";

/** The wait for a load's replay: until the counted updates are in, or
 * none came for the stall time; with no count, until none came for the
 * quiet time. */
const REPLAY_POLL_MS = 20;
const REPLAY_QUIET_MS = 1000;
const REPLAY_STALL_MS = 5000;

/** The clock of the wait before a load; a test replaces it. */
export interface GeminiLoadClock { now(): Date; sleep(ms: number): Promise<void> }
const SYSTEM_CLOCK: GeminiLoadClock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((done) => { setTimeout(done, ms).unref?.(); }),
};

export const GEMINI_ACP_DRIVER_PROFILE: TurnAgentProfile = {
  ...GEMINI_DRIVER_PROFILE,
  identity: "deferred",
  // ACP has no `result` line: a turn ends with the prompt response, and a
  // process that exits without one fails the turn in completeTurn below.
  streamEndsWithResult: false,
  capabilities: { ...GEMINI_DRIVER_PROFILE.capabilities, interrupt: true },
  buildTurnCommand(input) {
    const settings = input as typeof input & GeminiTurnSettings;
    return buildGeminiAcpCommand({ autonomy: input.autonomy, model: input.model, sandboxed: input.sandboxed,
      home: settings.geminiHome ?? input.hermeticHome ?? undefined, policyPath: settings.geminiPolicyPath });
  },
};

/** Native ACP quota input includes cached tokens but omits their split.
 * Preserve the reported total and output; do not invent uncached input. */
export function geminiAcpUsage(result: Record<string, unknown>) {
  const usage = emptyUsage();
  const meta = result._meta as { quota?: { token_count?: Record<string, unknown> } } | undefined;
  const counts = meta?.quota?.token_count;
  if (!counts) return usage;
  const input = reportedTokenCount(counts.input_tokens);
  usage.output_tokens = reportedTokenCount(counts.output_tokens);
  if (input !== null && usage.output_tokens !== null) usage.total_tokens = safeTokenSum(input, usage.output_tokens);
  return usage;
}

export class GeminiAcpSessionDriver extends TurnAgentSessionDriver {
  private acp: GeminiAcpTransport | null = null;
  private transcriptHome: string | null = null;
  private promptStarted = false;
  /** Updates received before the prompt: a load's replay of the history. */
  private replayed = 0;
  private replayedAt = 0;
  /** The turn's assistant text: chunks join into one message until a tool
   * call closes it (lane AN1: every message of the turn, a blank line
   * between two). */
  private turnAnswer = new AnswerCollector();
  private stopReason: string | null = null;
  private interruptRequested = false;
  private inputEnded = false;
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly turnTimeoutMs: number | null;
  /** The caller's answers to Gemini's `session/request_permission` (caller-permissions.ts). */
  private readonly permissions: CallerPermissions;
  private readonly clock: GeminiLoadClock;

  constructor(options: TurnAgentDriverOptions & {
    permissionPolicy?: "default" | "deny"; permissionTimeoutMs?: number; turnTimeoutMs?: number | null; loadClock?: GeminiLoadClock;
  }) {
    let start: (child: SessionProcess, text: string) => void = () => {};
    let rememberHome: (home: string) => void = () => {};
    let refusal: (brandHome: string) => string | null = () => null;
    super({ ...options, profile: GEMINI_ACP_DRIVER_PROFILE,
      spawnTurn: async (build, abandoned) => {
        let acp = true;
        const child = await options.spawnTurn((extras) => {
          const argv = build(extras);
          // A move's command (gemini-rebind.ts) is no ACP server.
          acp = argv.includes("--acp");
          const redirected = argv.find((arg) => arg.startsWith("GEMINI_CLI_HOME="));
          const brandHome = redirected === undefined ? options.harnessHome : join(redirected.slice("GEMINI_CLI_HOME=".length), ".gemini");
          rememberHome(brandHome);
          // Thrown before anything starts: a Gemini process that starts
          // here would delete the session's history (gemini-store-guard.ts).
          const reason = acp ? refusal(brandHome) : null;
          if (reason !== null) throw new Error(reason);
          return argv;
        }, abandoned);
        if (!acp) return child;
        return new Proxy(child, { get(target, key) {
          if (key === "writeRaw") return (text: string) => { start(target, text); return { ok: true }; };
          if (key === "endInput") return () => {};
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        } });
      },
    });
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: options.permissionPolicy ?? "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
    this.turnTimeoutMs = options.turnTimeoutMs ?? null;
    this.clock = options.loadClock ?? SYSTEM_CLOCK;
    refusal = (brandHome) => {
      const id = this.nativeSessionId();
      return id === null ? null : geminiLoadRefusal(brandHome, this.options.cwd, id);
    };
    start = (child, text) => { void this.deliver(child, text); };
    rememberHome = (home) => { this.transcriptHome = home; };
  }

  protected override async startTurn(text: string): Promise<void> {
    this.acp = null;
    this.promptStarted = false;
    this.turnAnswer = new AnswerCollector();
    this.stopReason = null;
    this.interruptRequested = false;
    this.clearTurnTimer();
    if (this.turnTimeoutMs !== null) {
      const turn = this.fsm.activeTurn;
      this.turnTimer = setTimeout(() => {
        if (this.finished || this.fsm.activeTurn !== turn) return;
        this.interruptRequested = true;
        this.cancelPrompt();
        this.turnTimer = setTimeout(() => {
          if (!this.finished && this.fsm.activeTurn === turn) void this.finish("timeout", 1);
        }, this.turnTimeoutMs!);
        this.turnTimer.unref?.();
      }, this.turnTimeoutMs);
      this.turnTimer.unref?.();
    }
    await super.startTurn(text);
  }

  private async deliver(child: SessionProcess, text: string): Promise<void> {
    const turn = this.fsm.activeTurn;
    const current = () => this.receivesTurnOutput && this.fsm.activeTurn === turn && this.acp === transport;
    const transport = new GeminiAcpTransport({
      write: (line) => child.writeRaw(line).ok,
      onUpdate: (update, raw) => {
        if (!this.promptStarted) { this.replayed++; this.replayedAt = Date.now(); }
        else if (current()) this.applyUpdate(update, raw);
      },
      onFailure: (error) => { if (current()) this.transportFailure(error); },
      // Gemini asks where its approval mode leaves a tool call open (--auto low);
      // the caller answers, and the deny policy answers for the caller.
      onPermission: (request) => {
        if (!current()) return "deny";
        const subject = acpPermissionSubject(request.toolCall);
        return this.permissions.ask(subject.tool, subject.input, request.raw);
      },
    });
    this.acp = transport;
    try {
      await transport.initialize();
      if (!current()) return;
      const brandHome = this.transcriptHome ?? this.options.harnessHome;
      const resumeId = this.nativeSessionId() ?? undefined;
      // A load in the clock minute the transcript file is named for would
      // overwrite the transcript (gemini-store-guard.ts): wait it out.
      const files = resumeId === undefined ? null : geminiSessionFiles(brandHome, this.options.cwd, resumeId);
      // A store codemux cannot read gives no count and no wait.
      const replay = resumeId === undefined || files === null ? 0 : geminiReplayUpdateCount(files, resumeId);
      const delay = resumeId === undefined ? 0 : geminiLoadDelayMs(files, resumeId, this.clock.now());
      if (delay > 0) {
        this.emitError(false, "codemux", `waiting ${Math.ceil(delay / 1000)} s before the Gemini session is loaded: ` +
          "Gemini CLI 0.60.0 overwrites a session that is loaded in the clock minute it was created in");
        await this.clock.sleep(delay);
        if (!current()) return;
      }
      this.replayed = 0;
      const id = await transport.open({ cwd: this.options.cwd, resumeId });
      if (!current()) return;
      // Gemini replays the loaded history as updates after its answer to
      // the load, without waiting. The prompt goes out once they are in, so
      // no old answer or tool call is taken for this turn's.
      this.replayedAt = Date.now();
      while (replay === null ? Date.now() - this.replayedAt < REPLAY_QUIET_MS
        : this.replayed < replay && Date.now() - this.replayedAt < REPLAY_STALL_MS) {
        await this.clock.sleep(REPLAY_POLL_MS);
        if (!current()) return;
      }
      if (!GEMINI_SESSION_ID_PATTERN.test(id)) throw new Error("Gemini ACP returned a non-UUID session identity");
      this.adoptSessionId(id);
      const before = readGeminiAcpTranscript(brandHome, this.options.cwd, id);
      this.promptStarted = true;
      const pending = transport.prompt(text);
      this.cancelPrompt();
      const result = await pending;
      if (!current()) return;
      this.stopReason = result.stopReason as string;
      const nativeUsage = geminiAcpUsage(result);
      const transcriptUsage = geminiAcpTranscriptUsage(before, readGeminiAcpTranscript(brandHome, this.options.cwd, id));
      this.turnUsage = transcriptUsage !== null &&
        (nativeUsage.total_tokens === null || transcriptUsage.total_tokens === nativeUsage.total_tokens)
        ? transcriptUsage : nativeUsage;
      if (this.turnUsage.input_tokens === null) {
        this.emitError(false, "harness", "Gemini ACP did not provide a usable transcript token split; input and cached usage are unknown");
      }
      if (!["end_turn", "max_tokens", "max_turn_requests"].includes(this.stopReason) &&
          !(this.stopReason === "cancelled" && this.interruptRequested)) { // allow-british: native ACP enum
        this.turnError = `Gemini ACP stopped with ${this.stopReason}`;
      }
      if (this.turnError === null && this.stopReason !== "cancelled" && this.turnAnswer.size > 0) { // allow-british: native ACP enum
        // Native ACP reports assistant text only as chunks; the terminal
        // assistant_message is codemux's assembly of this turn's own
        // chunks, raw null like the whole-stdout drivers' verdict answer.
        this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "assistant_message", null,
          { text: assembleAnswer(this.turnAnswer.transcript().messages), turn_id: this.fsm.activeTurn }));
      }
      child.endInput();
    } catch (error) {
      if (current()) this.transportFailure(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private transportFailure(error: Error): void {
    if (!this.receivesTurnOutput) return;
    this.emitError(true, "harness", error.message);
    void this.finish("crash", 1);
  }

  private applyUpdate(update: Record<string, unknown>, raw: string): void {
    const content = update.content as { type?: string; text?: unknown } | undefined;
    if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
      this.turnAnswer.text(content.text);
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "assistant_delta", raw,
        { delta: content.text, turn_id: this.fsm.activeTurn }));
    } else if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string") {
      this.turnAnswer.close();
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_call", raw,
        { call_id: update.toolCallId, name: String(update.title ?? update.kind ?? "tool"), input: update.rawInput ?? null }));
    } else if (update.sessionUpdate === "tool_call_update" && typeof update.toolCallId === "string" &&
        (update.status === "completed" || update.status === "failed")) {
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_result", raw,
        { call_id: update.toolCallId, output: update.content ?? null, is_error: update.status === "failed" }));
    }
  }

  override handleHarnessLine(line: string): void {
    if (this.takeMoveLine(line)) return;
    if (this.receivesTurnOutput) this.acp?.handleLine(line);
  }

  /** Gemini closed its stdout before the prompt response: nothing can
   * answer the prompt now, and a child that stays alive would hold the
   * turn open. The child is stopped, and its exit fails the turn. */
  override handleHarnessEnd(): void {
    if (this.stopReason !== null || this.acp === null || this.fsm.state !== "turn_active" || !this.receivesTurnOutput) return;
    this.turnError ??= "Gemini ACP closed its output before the prompt response";
    this.turnProc?.requestStop();
  }

  override handleCallerEnd(error?: unknown): void { this.inputEnded = true; super.handleCallerEnd(error); }

  override handleCallerLine(line: string): void {
    let value: unknown;
    try { value = JSON.parse(line); } catch { super.handleCallerLine(line); return; }
    if (value && typeof value === "object" && ["permission_decision", "permission_response"].includes((value as { type?: unknown }).type as string) && !this.finished) {
      const input = this.fsm.nextInputSeq();
      const parsed = parseInputLine(line, { capabilities: this.capabilities,
        hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: this.permissions.ids(), shuttingDown: this.inputEnded });
      if (!parsed.ok || parsed.message.type !== "permission_decision") {
        this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, false, parsed.ok ? "malformed" : parsed.reason));
        return;
      }
      this.permissions.decide(input, parsed.message);
      return;
    }
    if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== "interrupt" || this.finished) {
      super.handleCallerLine(line); return;
    }
    const input = this.fsm.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: this.capabilities,
      hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: new Set(), shuttingDown: this.inputEnded });
    this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, parsed.ok, parsed.ok ? undefined : parsed.reason));
    if (!parsed.ok || this.finished) return;
    this.interruptRequested = true;
    this.cancelPrompt();
  }

  private cancelPrompt(): void {
    if (!this.interruptRequested || !this.promptStarted || !this.receivesTurnOutput) return;
    this.permissions.supersede();
    try { this.acp?.cancel(); } catch (error) { this.transportFailure(error as Error); }
  }

  private clearTurnTimer(): void {
    if (this.turnTimer !== null) clearTimeout(this.turnTimer);
    this.turnTimer = null;
  }

  protected override promptDeliverable(text: string): boolean {
    return rpcPromptDeliverable("gemini", text, this.sessionId);
  }

  protected override clearTimers(): void { this.permissions.supersede(); this.clearTurnTimer(); super.clearTimers(); }

  protected override completeTurn(outcome: SessionChildOutcome): void {
    this.permissions.supersede();
    this.clearTurnTimer();
    const transport = this.acp;
    this.acp = null;
    transport?.close();
    if (this.stopReason === null) this.turnError ??= "Gemini ACP exited without a prompt response";
    if (this.stopReason !== "cancelled" || !this.interruptRequested || outcome.code !== 0 || outcome.signal !== null || this.fsm.activeTurn === null) { // allow-british: native ACP enum
      super.completeTurn(outcome); return;
    }
    const turnId = this.fsm.activeTurn;
    this.lastChildOutcome = outcome;
    this.turnProc = null;
    if (!this.settleInterruptedTurn()) return;
    const failure = this.fsm.transition({ kind: "turn_completed", turnId });
    if (failure !== null) { this.transportFailure(new Error(failure.message)); return; }
    const usage = this.turnUsage ?? emptyUsage();
    this.cumulative = addUsage(this.cumulative, usage);
    this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "turn_completed", null,
      { turn_id: turnId, finish: "interrupted", reason: "the Gemini turn was interrupted", usage, ...this.modelFields() }));
    appendSessionTurnCallRecord(this.callLedger, this.ledgerSessionId(), turnId,
      this.turnStartedAt.get(turnId) ?? Date.now(), "interrupted", usage, null);
    this.turnStartedAt.delete(turnId);
    this.stampActivity();
  }
}
