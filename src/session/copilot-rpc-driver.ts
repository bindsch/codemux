import { appendSessionTurnCallRecord } from "../call-log.js";
import type { BaseAdapter, RunContext } from "../adapters/base.js";
import { emptyUsage } from "../result-envelope/common.js";
import type { ResultUsageBlock, RunRequest } from "../types.js";
import { buildEvent, buildInputAck, parseInputLine } from "./protocol.js";
import type { SessionChildOutcome, SessionProcess } from "./process.js";
import { TurnAgentSessionDriver } from "./turn-driver.js";
import type { TurnAgentDriverOptions, TurnCommandInput } from "./turn-driver-types.js";
import { COPILOT_DRIVER_PROFILE } from "./copilot-driver.js";
import { buildCopilotRpcLaunch } from "./copilot-rpc-config.js";
import { COPILOT_DENIAL_FEEDBACK, CopilotRpcControl, type CopilotRpcSessionConfig } from "./copilot-rpc-control.js";
import { copilotUsageDelta } from "./copilot-profile.js";
import { copilotRequestUsage } from "../copilot-usage.js";
import { addUsage } from "./usage.js";
import { rpcPromptDeliverable } from "./rpc-prompt-bounds.js";
import { CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";

export interface CopilotRpcDriverOptions extends TurnAgentDriverOptions {
  adapter: BaseAdapter;
  request: RunRequest;
  context(): RunContext | undefined;
  permissionPolicy?: "default" | "deny";
  permissionTimeoutMs?: number;
  turnTimeoutMs?: number | null;
  rpcTimeoutMs?: number;
}

/** Each turn uses native --headless --stdio RPC and the existing S1
 * identity, registry, final-home and process-tree lifecycle. Shared spawn
 * must deliver raw stdout to handleHarnessBytes/end, not the line parser.
 * Native session.idle plus completed metrics/detach becomes the base
 * profile's result verdict. Abort is credited only with a native abort
 * event, never merely because codemux sent an abort request. */
export class CopilotRpcSessionDriver extends TurnAgentSessionDriver {
  private control: CopilotRpcControl | null = null;
  private child: SessionProcess | null = null;
  private input: TurnCommandInput | null = null;
  private config: CopilotRpcSessionConfig | null = null;
  private baseline: ResultUsageBlock | null = null;
  private rpcUsage: ResultUsageBlock | null = null;
  private promptAccepted = false;
  private promptStarted = false;
  private idleSeen = false;
  private abortSent = false;
  private aborted = false;
  private interruptRequested = false;
  private inputEnded = false;
  private nativeFailed = false;
  private interruptReason = "the caller interrupted the copilot turn";
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly rpcOptions: CopilotRpcDriverOptions;
  /** The caller's answers to Copilot's `permission.requested` events (caller-permissions.ts). */
  private readonly permissions: CallerPermissions;

  constructor(options: CopilotRpcDriverOptions) {
    let owner: CopilotRpcSessionDriver;
    super({
      ...options,
      profile: {
        ...COPILOT_DRIVER_PROFILE,
        capabilities: { ...COPILOT_DRIVER_PROFILE.capabilities, interrupt: true },
        buildTurnCommand(input) {
          const built = buildCopilotRpcLaunch({ adapter: options.adapter, request: options.request,
            context: options.context(), turn: input, harnessHome: options.harnessHome });
          owner.input = input;
          owner.config = built.config;
          return built.argv;
        },
        parseTurnOutput(stdout, id) {
          const verdict = COPILOT_DRIVER_PROFILE.parseTurnOutput!(stdout, id);
          return { ...verdict, usage: owner.rpcUsage ?? emptyUsage(),
            failed: verdict.failed || !owner.idleSeen };
        },
      },
      spawnTurn: async (build, abandoned) => {
        const child = await options.spawnTurn(build, abandoned);
        owner.child = child;
        owner.openControl(child);
        return new Proxy(child, {
          get(target, key) {
            if (key === "writeRaw") return (text: string) => {
              void owner.beginPrompt(text);
              return { ok: true };
            };
            if (key === "endInput") return () => {};
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    owner = this;
    this.rpcOptions = options;
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: options.permissionPolicy ?? "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS, denialText: COPILOT_DENIAL_FEEDBACK });
  }

  private openControl(child: SessionProcess): void {
    if (this.sessionId === null) throw new Error("Copilot RPC session identity is missing");
    const turn = this.fsm.activeTurn;
    const control = new CopilotRpcControl({
      sessionId: this.sessionId, denyPermissions: this.rpcOptions.permissionPolicy === "deny",
      timeoutMs: this.rpcOptions.rpcTimeoutMs,
      write: (bytes) => {
        const result = child.writeRaw(Buffer.from(bytes).toString("utf8"));
        if (!result.ok) throw new Error("could not write Copilot RPC input");
      },
      // Copilot asks for what its own grants leave open (--auto low: everything
      // but reads); the caller answers, and the deny policy answers for the caller.
      onPermission: (data, event) => {
        if (!this.currentControl(control, turn)) return "deny";
        const request = typeof data.permissionRequest === "object" && data.permissionRequest !== null ? data.permissionRequest as Record<string, unknown> : data;
        const kind = [request.kind, request.toolName].find((value) => typeof value === "string" && value !== "") as string | undefined;
        return this.permissions.ask(kind ?? "other", request, JSON.stringify(event));
      },
      onEvent: (event) => { if (this.currentControl(control, turn)) this.nativeEvent(event); },
      onFailure: (error) => { if (this.currentControl(control, turn)) this.rpcFailure(error); },
    });
    this.control = control;
  }

  private currentControl(control: CopilotRpcControl, turn: string | null): boolean {
    return this.receivesTurnOutput && this.control === control && this.fsm.activeTurn === turn;
  }

  private async beginPrompt(text: string): Promise<void> {
    const control = this.control!;
    const turn = this.fsm.activeTurn, resumed = !this.input!.firstTurn;
    try {
      await control.open(resumed, this.config!);
      if (!this.currentControl(control, turn)) return;
      await control.configureAutonomy(this.options.autonomy);
      if (!this.currentControl(control, turn)) return;
      const baseline = resumed ? await control.usage() : null;
      if (!this.currentControl(control, turn)) return;
      this.baseline = baseline;
      this.promptStarted = true;
      await control.send(text);
      if (!this.currentControl(control, turn)) return;
      this.promptAccepted = true;
      this.sendAbort();
    } catch (error) { if (this.currentControl(control, turn)) this.rpcFailure(error); }
  }

  protected override async startTurn(text: string): Promise<void> {
    this.control?.close();
    this.control = null;
    this.child = null;
    this.baseline = null;
    this.rpcUsage = null;
    this.promptAccepted = false;
    this.promptStarted = false;
    this.idleSeen = false;
    this.abortSent = false;
    this.aborted = false;
    this.interruptRequested = false;
    this.nativeFailed = false;
    this.interruptReason = "the caller interrupted the copilot turn";
    this.clearTurnTimer();
    const timeout = this.rpcOptions.turnTimeoutMs;
    if (timeout !== undefined && timeout !== null) {
      const turnId = this.fsm.activeTurn;
      this.turnTimer = setTimeout(() => {
        if (this.finished || this.fsm.activeTurn !== turnId) return;
        this.interruptRequested = true;
        this.interruptReason = "the copilot turn timeout expired";
        this.sendAbort();
        this.turnTimer = setTimeout(() => {
          if (!this.finished && this.fsm.activeTurn === turnId) void this.finish("timeout", 1);
        }, timeout);
        this.turnTimer.unref?.();
      }, timeout);
      this.turnTimer.unref?.();
    }
    await super.startTurn(text);
  }

  private clearTurnTimer(): void {
    if (this.turnTimer !== null) clearTimeout(this.turnTimer);
    this.turnTimer = null;
  }

  protected override promptDeliverable(text: string): boolean {
    return rpcPromptDeliverable("copilot", text, this.sessionId);
  }

  protected override clearTimers(): void {
    this.permissions.supersede();
    this.clearTurnTimer();
    super.clearTimers();
  }

  override dispose(): void {
    this.control?.close();
    super.dispose();
  }

  handleHarnessBytes(bytes: Uint8Array): void {
    if (!this.settled) this.control?.receive(bytes);
  }

  override handleHarnessEnd(): void { this.control?.end(); }

  override handleHarnessLine(_line: string): void {
    this.rpcFailure(new Error("Copilot RPC requires raw-byte stdout framing"));
  }

  override handleCallerEnd(error?: unknown): void {
    this.inputEnded = true;
    super.handleCallerEnd(error);
  }

  override handleCallerLine(line: string): void {
    let decoded: unknown;
    try { decoded = JSON.parse(line); }
    catch { super.handleCallerLine(line); return; }
    if (typeof decoded === "object" && decoded !== null && !this.finished &&
        ["permission_decision", "permission_response"].includes((decoded as { type?: unknown }).type as string)) {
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
    if (typeof decoded !== "object" || decoded === null ||
        (decoded as { type?: unknown }).type !== "interrupt" || this.finished) {
      super.handleCallerLine(line);
      return;
    }
    const inputSeq = this.fsm.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: this.capabilities,
      hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: new Set<string>(),
      shuttingDown: this.inputEnded });
    this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), inputSeq, parsed.ok,
      parsed.ok ? undefined : parsed.reason));
    if (!parsed.ok || this.finished) return;
    this.interruptRequested = true;
    this.sendAbort();
  }

  private sendAbort(): void {
    if (!this.interruptRequested || !this.promptAccepted || this.abortSent || this.idleSeen || !this.receivesTurnOutput) return;
    this.permissions.supersede();
    this.abortSent = true;
    const control = this.control!, turn = this.fsm.activeTurn;
    void control.abort().then((value) => {
      if (!this.currentControl(control, turn)) return;
      if (typeof value !== "object" || value === null || (value as { success?: unknown }).success !== true) {
        this.rpcFailure(new Error("Copilot RPC did not confirm the abort"));
      }
    }, (error: unknown) => { if (this.currentControl(control, turn)) this.rpcFailure(error); });
  }

  private nativeEvent(event: Record<string, unknown>): void {
    if (!this.receivesTurnOutput || !this.promptStarted || event.agentId !== undefined) return;
    if (event.type === "abort") {
      const reason = (event.data as { reason?: unknown } | undefined)?.reason;
      this.aborted = this.abortSent && reason === "user_initiated";
      if (!this.aborted) this.nativeFailed = true;
    }
    if (event.type === "session.error") this.nativeFailed = true;
    // A streaming session (copilot-rpc-control.ts `streaming: true`) names
    // each piece of answer text and each model request's usage as it goes.
    const data = event.data as { deltaContent?: unknown } | undefined;
    if (event.type === "assistant.message_delta" && typeof data?.deltaContent === "string" && data.deltaContent !== "") {
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "assistant_delta", null, { delta: data.deltaContent, turn_id: this.fsm.activeTurn }));
    }
    const requestUsage = event.type === "assistant.usage" ? copilotRequestUsage(data) : null;
    if (requestUsage !== null) {
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "usage", null, { turn_id: this.fsm.activeTurn, usage: requestUsage }));
    }
    if (event.type === "assistant.message" || event.type === "session.error") {
      super.handleHarnessLine(JSON.stringify(event));
    }
    if (event.type === "session.idle" && !this.idleSeen) {
      this.idleSeen = true;
      this.clearTurnTimer();
      void this.finishNativeTurn();
    }
  }

  private async finishNativeTurn(): Promise<void> {
    const control = this.control!, turn = this.fsm.activeTurn, child = this.child!;
    const baseline = this.baseline;
    try {
      const usage = await control.usage();
      if (!this.currentControl(control, turn)) return;
      this.rpcUsage = copilotUsageDelta(usage, baseline);
      await control.detach();
      if (!this.currentControl(control, turn)) return;
      super.handleHarnessLine(JSON.stringify({ type: "result", sessionId: this.sessionId,
        exitCode: this.nativeFailed ? 1 : 0 }));
      child.endInput();
    } catch (error) { if (this.currentControl(control, turn)) this.rpcFailure(error); }
  }

  private rpcFailure(error: unknown): void {
    if (!this.receivesTurnOutput) return;
    this.emitError(true, "harness", error instanceof Error ? error.message : String(error));
    void this.finish("crash", 1);
  }

  protected override completeTurn(outcome: SessionChildOutcome): void {
    this.permissions.supersede();
    this.clearTurnTimer();
    if (!this.aborted || !this.idleSeen || this.nativeFailed || this.rpcUsage === null ||
        outcome.code !== 0 || outcome.signal !== null || this.fsm.activeTurn === null) {
      super.completeTurn(outcome);
      return;
    }
    const turnId = this.fsm.activeTurn;
    this.lastChildOutcome = outcome;
    this.turnProc = null;
    this.child = null;
    this.adoptSessionId(this.sessionId!);
    if (this.finished || !this.settleInterruptedTurn()) return;
    const error = this.fsm.transition({ kind: "turn_completed", turnId });
    if (error !== null) { this.rpcFailure(error.message); return; }
    this.turnUsage = this.rpcUsage;
    this.cumulative = addUsage(this.cumulative, this.rpcUsage);
    this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "turn_completed", null, {
      turn_id: turnId, finish: "interrupted", reason: this.interruptReason, usage: this.rpcUsage,
      ...this.modelFields(),
    }));
    appendSessionTurnCallRecord(this.callLedger, this.ledgerSessionId(), turnId,
      this.turnStartedAt.get(turnId) ?? Date.now(), "interrupted", this.rpcUsage, this.turnModelEffective);
    this.turnStartedAt.delete(turnId);
    this.stampActivity();
  }
}
