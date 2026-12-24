/**
 * The permission channel of an agy (Antigravity) session.
 *
 * Antigravity's print mode, which a session otherwise runs, asks nobody:
 * it soft-denies a confirmation it cannot show ("Print mode: soft-denying
 * tool confirmation", in the binary). `agy acp` (1.6.3, `agy acp --help`:
 * "Start the Agent Client Protocol (ACP) stdio server") sends
 * `session/request_permission` with the options `allow_once`,
 * `allow_always` and `reject_once`, has the session modes `default`,
 * `accept-edits` and `plan`, and reopens a session with `session/resume`
 * (the bundled changelog and the binary's strings).
 *
 * A session at `--auto low` therefore runs `agy acp` as its one process,
 * and this driver stands between it and the print-mode driver: a user
 * line becomes `session/prompt`, each request is bridged to
 * `permission_request` and `permission_decision`
 * (caller-permissions.ts), and the prompt's result is handed to the
 * print-mode driver as the result line it reads, so the registry record,
 * the private home, the interrupt and the end path stay its own. The
 * `raw` of those events is the rendered line.
 *
 * `agy acp` takes none of the print mode's flags: no `--settings`, no
 * `--model`, no `--conversation` (its `--help`). The model goes in as
 * `session/set_model`, the conversation as `session/resume`. A provider
 * override rides `--settings`, so such a session keeps the print mode.
 *
 * No live session has run this: the test host's account is at its quota
 * limit. The path is taken only when codemux's environment sets
 * CODEMUX_TRY_UNPROVEN=1 (agy-ask-mode.ts). Not established
 * without a run: that the id `session/new` returns is the conversation
 * id `--conversation` reopens, and what the `default` mode asks about.
 */
import { AnswerCollector, assembleAnswer } from "../answer-complete.js";
import { unprovenNotice } from "../unproven-carriers.js";
import { ACP_END_REASONS, NamedAcpTransport, acpChunkText } from "./acp-ask.js";
import { acpReadInside } from "./asking-rule.js";
import { AgySessionDriver, type AgyDriverOptions } from "./agy-driver.js";
import { agySessionCapabilities } from "./agy-session.js";
import { acpPermissionSubject, CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import type { SessionProcess } from "./process.js";
import { buildEvent, buildInputAck, parseInputLine, type SessionCapabilities } from "./protocol.js";

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {});

/** The text of a user line the print-mode driver wrote (buildAgyUserMessage). */
function userText(line: string): string {
  const message = object((JSON.parse(line) as JsonObject)["message"]);
  const content = Array.isArray(message["content"]) ? message["content"] as JsonObject[] : [];
  return content.map((part) => (typeof part["text"] === "string" ? part["text"] : "")).join("");
}

export interface AgyAskDriverOptions extends AgyDriverOptions {
  /** The session runs `agy acp` (agyAsks). */
  asks: boolean;
  permissionTimeoutMs?: number;
}

export class AgyAskSessionDriver extends AgySessionDriver {
  private readonly asks: boolean;
  private readonly permissions: CallerPermissions;
  private readonly askCapabilities: SessionCapabilities;
  /** The ACP connection of the current process, and that process. */
  private acp: NamedAcpTransport | null = null;
  private acpProc: SessionProcess | null = null;
  private acpSession: string | null = null;
  private answer = new AnswerCollector();
  private prompting = false;
  private inputEnded = false;

  constructor(options: AgyAskDriverOptions) {
    super(options);
    this.asks = options.asks;
    if (options.asks) console.error(unprovenNotice("session.permission-channel", "agy"));
    this.askCapabilities = { ...agySessionCapabilities(), permissions: options.asks };
    // The print-mode driver reads this field when it announces the session and parses caller lines.
    (this as unknown as { capabilities: SessionCapabilities }).capabilities = this.askCapabilities;
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
  }

  /** The print-mode driver writes one user line per turn: over ACP it is one prompt. */
  protected override writeToHarness(line: string): void {
    if (!this.asks) { super.writeToHarness(line); return; }
    const proc = this.proc;
    if (proc === null) return;
    void this.prompt(proc, userText(line));
  }

  private async prompt(proc: SessionProcess, text: string): Promise<void> {
    this.answer = new AnswerCollector();
    this.prompting = true;
    const current = (): boolean => this.proc === proc && !this.settled;
    try {
      if (this.acpProc !== proc || this.acp === null) await this.open(proc);
      if (!current() || this.acp === null) return;
      const result = await this.acp.prompt(text);
      if (!current()) return;
      const stop = String(result.stopReason);
      this.result(ACP_END_REASONS.includes(stop) ? null : `Antigravity ACP stopped with ${stop}`);
    } catch (error) {
      if (current()) this.result((error instanceof Error ? error.message : String(error)).replaceAll("Gemini ACP", "Antigravity ACP"));
    }
  }

  /** The handshake of one process: initialize, open or reopen the session, set the mode and the model. */
  private async open(proc: SessionProcess): Promise<void> {
    this.acpProc = proc;
    this.acpSession = null;
    const acp = new NamedAcpTransport("Antigravity", {
      write: (frame) => proc.writeRaw(frame).ok,
      onUpdate: (update, raw) => { if (this.acp === acp && this.prompting) this.applyUpdate(update, raw); },
      onFailure: (error) => { if (this.acp === acp && this.proc === proc) this.result(error.message); },
      onPermission: (request) => {
        if (this.acp !== acp || this.finished || !this.prompting) return "deny";
        // The asking rule (asking-rule.ts): a read inside the working directory is not asked.
        if (acpReadInside(request.toolCall, this.options.cwd)) return "allow";
        const subject = acpPermissionSubject(request.toolCall);
        return this.permissions.ask(subject.tool, subject.input, request.raw);
      },
    });
    this.acp = acp;
    const initialized = await acp.initialize();
    const session = object(object(initialized.agentCapabilities).sessionCapabilities);
    const resumeId = this.conversationId ?? undefined;
    const id = await acp.open({ cwd: this.options.cwd, ...(resumeId === undefined ? {} : { resumeId }),
      resumeMethod: session.resume !== undefined && session.resume !== null ? "session/resume" : "session/load" });
    this.acpSession = id;
    // The print-mode driver reads the conversation's id off an `init` event, for a first turn that is interrupted.
    super.handleHarnessLine(JSON.stringify({ event: "init", conversation_id: id }));
    await acp.call("session/set_mode", { sessionId: id, modeId: "default" });
    if (this.options.model !== undefined) await acp.call("session/set_model", { sessionId: id, modelId: this.options.model });
  }

  /** The prompt's verdict, as the result line the print-mode driver reads. */
  private result(error: string | null): void {
    if (!this.prompting) return;
    this.prompting = false;
    this.permissions.supersede();
    const text = this.answer.size > 0 ? assembleAnswer(this.answer.transcript().messages) : "";
    const id = this.acpSession ?? this.conversationId;
    super.handleHarnessLine(JSON.stringify({ event: "result", result: {
      ...(id === null ? {} : { conversation_id: id }),
      ...(error !== null ? { status: "ERROR", error } : text.trim() === "" ? { status: "ERROR", error: "Antigravity ACP ended the prompt without an answer" } : { status: "SUCCESS", response: text }),
    } }));
  }

  private applyUpdate(update: JsonObject, raw: string): void {
    const text = acpChunkText(update);
    if (text !== null) { this.answer.text(text); return; }
    if (typeof update.toolCallId !== "string") return;
    if (update.sessionUpdate === "tool_call") {
      this.answer.close();
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_call", raw,
        { call_id: update.toolCallId, name: String(update.title ?? update.kind ?? "tool"), input: object(update.rawInput) }));
    } else if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
      this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "tool_result", raw,
        { call_id: update.toolCallId, output: update.rawOutput ?? update.content ?? null, is_error: update.status === "failed" }));
    }
  }

  override handleHarnessLine(line: string): void {
    if (!this.asks) { super.handleHarnessLine(line); return; }
    // A line that is no JSON object is not a frame (a banner or a log line beside the protocol).
    if (this.proc === this.acpProc && !this.settled && line.trimStart().startsWith("{")) this.acp?.handleLine(line);
  }

  override handleCallerEnd(error?: unknown): void { this.inputEnded = true; this.permissions.supersede(); super.handleCallerEnd(error); }

  override handleCallerLine(line: string): void {
    let value: unknown = null;
    if (this.asks) try { value = JSON.parse(line); } catch { /* the print-mode driver reports the line */ }
    const type = value !== null && typeof value === "object" ? (value as { type?: unknown }).type : undefined;
    if (this.finished || (type !== "permission_decision" && type !== "permission_response")) {
      // An interrupt stops the process, and a shutdown ends the session: nothing pending can be answered after either.
      if (type === "interrupt" || type === "shutdown") this.permissions.supersede();
      super.handleCallerLine(line);
      return;
    }
    const input = this.fsm.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: this.askCapabilities,
      hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: this.permissions.ids(), shuttingDown: this.inputEnded });
    if (!parsed.ok || parsed.message.type !== "permission_decision") {
      this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, false, parsed.ok ? "malformed" : parsed.reason));
      return;
    }
    this.permissions.decide(input, parsed.message);
  }

  /** An interrupt stops the process, and the next one opens its own connection: the open prompt is over. */
  protected override interruptTurn(): void {
    if (this.asks && this.fsm.state === "turn_active") {
      this.permissions.supersede();
      this.prompting = false;
      this.acp = null;
      this.acpProc = null;
    }
    super.interruptTurn();
  }

  protected override clearTimers(): void { this.permissions.supersede(); super.clearTimers(); }
}
