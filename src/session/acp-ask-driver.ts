/**
 * The permission channel of a Goose or OpenHands session.
 *
 * Both harnesses ask before a tool call only over ACP
 * (`session/request_permission`, served by `goose acp` and `openhands
 * acp`); their headless print mode, which every other turn runs, decides
 * alone. A session at `--auto low` without `--permission-policy deny` or
 * `--tools none` therefore runs each turn as
 * one ACP connection: one process per turn as before, the session reopened
 * by its native id, the prompt sent as `session/prompt`, and every request
 * bridged to `permission_request` and `permission_decision`
 * (caller-permissions.ts). Both harnesses ask about every call; the
 * asking rule (asking-rule.ts) leaves a read inside the working directory
 * unasked, so the driver answers such a request itself
 * (`AcpAskAgent.unasked`) and the caller sees every other one.
 *
 * The shared turn engine owns the registry record, the private home and
 * the end path. An interrupt stops the turn's process, as in print mode.
 * The turn's usage is what the harness's own records name
 * (`AcpAskAgent.readUsage`), else the session meter's sum on a provider
 * override (meter-tally.ts).
 *
 * The turn's verdict is the prompt's result. The server's input is closed
 * after it; a server that is still running a moment later is stopped, and
 * that stop is not the turn's failure.
 */
import { AnswerCollector, assembleAnswer } from "../answer-complete.js";
import { emptyUsage } from "../result-envelope.js";
import type { ResultUsageBlock } from "../types.js";
import { ACP_END_REASONS, AcpAskTurn, acpChunkText, acpPromptDeliverable } from "./acp-ask.js";
import { CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import type { GeminiAcpPermission } from "./gemini-acp.js";
import type { MeterTally } from "./meter-tally.js";
import type { SessionChildOutcome, SessionProcess } from "./process.js";
import { buildEvent, buildInputAck, MAX_ID_CHARS, parseInputLine } from "./protocol.js";
import { TurnAgentSessionDriver } from "./turn-driver.js";
import type { TurnAgentDriverOptions } from "./turn-driver-types.js";

type JsonObject = Record<string, unknown>;

/** What the driver needs to know about one harness's ACP server. */
export interface AcpAskAgent {
  /** The harness's name in error texts. */
  label: string;
  /** The native session id the server mints. */
  idPattern: RegExp;
  /** Whether a command the session spawns is the ACP server. */
  commandAsks(argv: readonly string[]): boolean;
  /** The server does not exit when its input closes: it is stopped once the prompt's result is in. */
  staysAfterResult?: boolean;
  /** The auth method the server wants named before it opens a session. */
  authenticate?: string;
  /** MCP servers the server takes only as `mcpServers` of the request that opens or reopens the session. */
  mcpServers?(options: TurnAgentDriverOptions): JsonObject[];
  /** Settings the server takes per ACP session. */
  configure?(call: (method: string, params: JsonObject) => Promise<JsonObject>, options: TurnAgentDriverOptions): Promise<void>;
  /** The `tool` and `input` of a `permission_request`. `calls` holds the turn's tool calls not yet finished, oldest first. */
  subject(request: GeminiAcpPermission, calls: readonly AcpOpenCall[]): { tool: string; input: JsonObject };
  /** A request codemux answers itself with an allow, without asking the caller: a read inside the working directory
   * on a harness that asks about every call (asking-rule.ts). */
  unasked?(request: GeminiAcpPermission, calls: readonly AcpOpenCall[], cwd: string): boolean;
  /** The harness's own record of the usage so far, read before the turn's process starts and after it exits; null when it names none. */
  readUsage?(sessionId: string | null, options: TurnAgentDriverOptions): ResultUsageBlock | null;
  /** The turn's usage from two readings. */
  turnUsage?(before: ResultUsageBlock | null, after: ResultUsageBlock | null): ResultUsageBlock;
}

/** One tool call the server announced and has not finished. */
export interface AcpOpenCall {
  id: string;
  /** The call's title. */
  name: string;
  input: JsonObject;
  /** The `tool_call` update as the server sent it. */
  update: JsonObject;
}

export interface AcpAskDriverOptions extends TurnAgentDriverOptions {
  ask: AcpAskAgent;
  permissionTimeoutMs?: number;
  /** The session meter's per-turn sum, on a provider override. */
  meterTally?: MeterTally | null;
}

/** How long a server may take to exit after its input closed, before it is stopped. */
const SERVER_EXIT_MS = 3_000;
const object = (value: unknown): JsonObject => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {});

export class AcpAskSessionDriver extends TurnAgentSessionDriver {
  private readonly ask: AcpAskAgent;
  private readonly tally: MeterTally | null;
  private readonly permissions: CallerPermissions;
  private acp: AcpAskTurn | null = null;
  /** The turn's process itself, whose input the engine's handle no longer closes. */
  private child: SessionProcess | null = null;
  private answer = new AnswerCollector();
  private stopReason: string | null = null;
  private inputEnded = false;
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  private usageBefore: ResultUsageBlock | null = null;
  /** The dialogue is over and codemux stopped the server: its exit status says nothing about the turn. */
  private serverStopped = false;
  /** The turn's tool calls that have not finished, by call id. */
  private readonly openCalls = new Map<string, AcpOpenCall>();

  constructor(options: AcpAskDriverOptions) {
    let deliver: (child: SessionProcess, text: string) => void = () => {};
    super({ ...options, spawnTurn: async (build, abandoned) => {
      let acp = false;
      const child = await options.spawnTurn((extras) => { const argv = build(extras); acp = options.ask.commandAsks(argv); return argv; }, abandoned);
      // A move's command (turn-driver-move.ts) is no ACP server.
      if (!acp) return child;
      // The engine's stdin carrier writes one prompt and closes the input. ACP keeps it open until the prompt's result.
      return new Proxy(child, { get(target, key) {
        if (key === "writeRaw") return (text: string) => { deliver(target, text); return { ok: true }; };
        if (key === "endInput") return () => {};
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } });
    this.ask = options.ask;
    this.tally = options.meterTally ?? null;
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
    deliver = (child, text) => { void this.deliver(child, text); };
  }

  protected override async startTurn(text: string): Promise<void> {
    this.acp = null;
    this.answer = new AnswerCollector();
    this.stopReason = null;
    this.openCalls.clear();
    this.clearTurnTimer();
    this.serverStopped = false;
    this.tally?.take();
    this.usageBefore = this.ask.readUsage?.(this.nativeSessionId(), this.options) ?? null;
    const timeout = this.options.turnTimeoutMs;
    if (timeout !== undefined && timeout !== null) {
      this.turnTimer = setTimeout(() => { if (!this.turnLeaderExited) this.stopTurnChild(); }, timeout);
      this.turnTimer.unref?.();
    }
    await super.startTurn(text);
  }

  private async deliver(child: SessionProcess, text: string): Promise<void> {
    const turn = this.fsm.activeTurn;
    const current = (): boolean => this.receivesTurnOutput && this.fsm.activeTurn === turn && this.acp === acp && !this.turnInterrupted;
    const acp: AcpAskTurn = new AcpAskTurn({
      label: this.ask.label, cwd: this.options.cwd, idPattern: this.ask.idPattern,
      resumeId: this.nativeSessionId() ?? undefined,
      write: (line) => child.writeRaw(line).ok,
      current,
      onSession: (id) => this.adoptSessionId(id),
      ...(this.ask.configure === undefined ? {} : { configure: (call) => this.ask.configure!(call, this.options) }),
      ...(this.ask.mcpServers === undefined ? {} : { mcpServers: this.ask.mcpServers(this.options) }),
      ...(this.ask.authenticate === undefined ? {} : { authenticate: this.ask.authenticate }),
      onUpdate: (update, raw) => this.applyUpdate(update, raw),
      ask: (request) => {
        // The session is ending: the caller can answer nothing, so the open turn drains without the call.
        if (this.finished) return "deny";
        const open = [...this.openCalls.values()];
        if (this.ask.unasked?.(request, open, this.options.cwd) === true) return "allow";
        const subject = this.ask.subject(request, open);
        return this.permissions.ask(subject.tool, subject.input, request.raw);
      },
      onFailure: (error) => this.failTurn(error),
    });
    this.acp = acp;
    this.child = child;
    try {
      const result = await acp.run(text);
      if (result === null) return;
      this.stopReason = result.stopReason as string;
      if (!ACP_END_REASONS.includes(this.stopReason)) this.turnError ??= `${this.ask.label} ACP stopped with ${this.stopReason}`;
      if (this.turnError === null && this.answer.size > 0) {
        // ACP names assistant text only as chunks: the message is codemux's assembly of this turn's own.
        this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "assistant_message", null,
          { text: assembleAnswer(this.answer.transcript().messages), turn_id: this.fsm.activeTurn }));
      }
      this.endServer(child);
    } catch (error) {
      if (current()) this.failTurn(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** The ACP dialogue failed: the turn fails and its process is stopped. The session stays open for the next turn. */
  private failTurn(error: Error): void {
    if (!this.receivesTurnOutput || this.fsm.state !== "turn_active") return;
    this.turnError ??= error.message;
    this.permissions.supersede();
    if (this.child !== null) this.endServer(this.child);
  }

  /** The dialogue is over: the server's input closes, and a server that stays is stopped. */
  private endServer(child: SessionProcess): void {
    child.endInput();
    const stop = (): void => {
      if (this.child !== child || this.turnLeaderExited) return;
      this.serverStopped = true;
      child.requestStop();
    };
    if (this.ask.staysAfterResult === true) { stop(); return; }
    const timer = setTimeout(stop, SERVER_EXIT_MS);
    timer.unref?.();
  }

  private applyUpdate(update: JsonObject, raw: string): void {
    const text = acpChunkText(update);
    if (text !== null) { this.answer.text(text); return; }
    if (typeof update.toolCallId !== "string") return;
    if (update.sessionUpdate === "tool_call") {
      this.answer.close();
      const name = String(update.title ?? update.kind ?? "tool"), input = object(update.rawInput);
      this.openCalls.set(update.toolCallId, { id: update.toolCallId, name, input, update });
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_call", raw, { call_id: update.toolCallId, name, input }));
    } else if (update.sessionUpdate === "tool_call_update") {
      const open = this.openCalls.get(update.toolCallId);
      // Arguments that arrive after the call was announced.
      if (open !== undefined && update.rawInput !== undefined) open.input = object(update.rawInput);
      if (update.status !== "completed" && update.status !== "failed") return;
      this.openCalls.delete(update.toolCallId);
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_result", raw,
        { call_id: update.toolCallId, output: update.rawOutput ?? update.content ?? null, is_error: update.status === "failed" }));
    }
  }

  override handleHarnessLine(line: string): void {
    if (this.takeMoveLine(line)) return;
    if (this.receivesTurnOutput) this.acp?.handleLine(line);
  }

  /** The harness closed its output before the prompt's result: nothing can answer the prompt now. */
  override handleHarnessEnd(): void {
    if (this.stopReason !== null || this.acp === null || this.fsm.state !== "turn_active" || !this.receivesTurnOutput) return;
    this.turnError ??= `${this.ask.label} ACP closed its output before the prompt response`;
    this.turnProc?.requestStop();
  }

  override handleCallerEnd(error?: unknown): void { this.inputEnded = true; super.handleCallerEnd(error); }

  override handleCallerLine(line: string): void {
    let value: unknown;
    try { value = JSON.parse(line); } catch { super.handleCallerLine(line); return; }
    const type = value !== null && typeof value === "object" ? (value as { type?: unknown }).type : undefined;
    if (this.finished || (type !== "permission_decision" && type !== "permission_response")) { super.handleCallerLine(line); return; }
    const input = this.fsm.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: this.capabilities,
      hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: this.permissions.ids(), shuttingDown: this.inputEnded });
    if (!parsed.ok || parsed.message.type !== "permission_decision") {
      this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, false, parsed.ok ? "malformed" : parsed.reason));
      return;
    }
    this.permissions.decide(input, parsed.message);
  }

  /** An interrupt stops the turn's process: nothing pending can be answered after it. */
  protected override stopTurnChild(): void { this.permissions.supersede(); super.stopTurnChild(); }

  protected override promptDeliverable(text: string): boolean {
    return acpPromptDeliverable(text, this.nativeSessionId() ?? "x".repeat(MAX_ID_CHARS));
  }

  private clearTurnTimer(): void {
    if (this.turnTimer !== null) clearTimeout(this.turnTimer);
    this.turnTimer = null;
  }

  protected override clearTimers(): void { this.permissions.supersede(); this.clearTurnTimer(); super.clearTimers(); }

  protected override completeTurn(outcome: SessionChildOutcome): void {
    this.permissions.supersede();
    this.clearTurnTimer();
    const acp = this.acp;
    this.acp = null;
    acp?.close();
    this.child = null;
    if (this.stopReason === null && !this.turnInterrupted) this.turnError ??= `${this.ask.label} ACP exited without a prompt response`;
    // The process has exited: the harness has written its records, and the meter has every response of the turn.
    const metered = this.tally?.take() ?? null;
    // A turn that never named its session has no record to read.
    const native = this.nativeSessionId();
    const recorded = native === null ? null : this.ask.turnUsage?.(this.usageBefore, this.ask.readUsage?.(native, this.options) ?? null) ?? null;
    this.turnUsage = recorded !== null && recorded.total_tokens !== null ? recorded : metered ?? recorded ?? emptyUsage();
    super.completeTurn(this.serverStopped && !this.turnInterrupted ? { ...outcome, code: 0, signal: null } : outcome);
  }
}
