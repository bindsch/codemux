/**
 * The permission channel of a qwen session.
 *
 * Qwen Code 0.24.0 asks an outside program before a tool call only in its
 * SDK mode: with `--input-format stream-json`, and after a first input
 * message that is an `initialize` control request, its permission
 * controller sends `control_request` with `subtype: "can_use_tool"` on
 * stdout and waits for a `control_response` whose `behavior` is `allow` or
 * `deny` (packages/cli/src/nonInteractive, read in the installed bundle
 * chunks/session-XODWSTJ3.js: handleFirstMessage and
 * handleOutgoingPermissionRequest). With any other input format it
 * decides by its approval mode and asks nobody.
 *
 * A turn at `--auto low` (`--approval-mode default`, where file edits and
 * shell commands need an approval) therefore runs in that mode
 * (qwen-session.ts), and this driver carries it: it sends the two input
 * messages, bridges each request to `permission_request` and
 * `permission_decision` (caller-permissions.ts), and closes the input when
 * the result message arrives. The stream-json output is the wire the turn
 * reader already reads. Every other turn is the plain turn driver's.
 *
 * Qwen cancels a request it got no answer to after the time the
 * `initialize` message names, at most ten minutes; a longer
 * `--permission-timeout` ends at that bound.
 */
import { CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import type { SessionChildOutcome, SessionProcess } from "./process.js";
import { buildInputAck, parseInputLine } from "./protocol.js";
import { TurnAgentSessionDriver } from "./turn-driver.js";
import type { TurnAgentDriverOptions } from "./turn-driver-types.js";

/** Qwen's own bound on the wait for an answer (MAX_CAN_USE_TOOL_TIMEOUT_MS). */
export const QWEN_MAX_ASK_TIMEOUT_MS = 600_000;

/** Whether a turn's command runs qwen in the mode that asks. */
export function qwenCommandAsks(argv: readonly string[]): boolean {
  return argv.some((arg, index) => argv[index - 1] === "--input-format" && arg === "stream-json");
}

/** The two input lines that start an asking turn: the SDK handshake, then the prompt. */
export function qwenAskInput(prompt: string, timeoutMs: number): string {
  // The harness's wait is a little longer than codemux's, so codemux's timeout is the one that answers.
  const wait = Math.min(timeoutMs + 5_000, QWEN_MAX_ASK_TIMEOUT_MS);
  return `${JSON.stringify({ type: "control_request", request_id: "codemux-initialize", request: { subtype: "initialize", timeout: { canUseTool: wait } } })}\n` +
    `${JSON.stringify({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null })}\n`;
}

export type QwenControl =
  | { kind: "ask"; requestId: string; tool: string; input: Record<string, unknown> }
  /** Another control line: not part of the turn's answer stream. */
  | { kind: "control" }
  | { kind: "result" };

/** Reads one stdout line of an asking turn; null for every message the turn reader takes. */
export function parseQwenControl(line: string): QwenControl | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  if (message["type"] === "result") return { kind: "result" };
  if (message["type"] !== "control_request" && message["type"] !== "control_response" && message["type"] !== "control_cancel_request") return null;
  const request = message["request"] as Record<string, unknown> | null | undefined;
  if (message["type"] !== "control_request" || typeof message["request_id"] !== "string" || typeof request !== "object" || request === null ||
      request["subtype"] !== "can_use_tool" || typeof request["tool_name"] !== "string" || request["tool_name"] === "") return { kind: "control" };
  const input = typeof request["input"] === "object" && request["input"] !== null && !Array.isArray(request["input"]) ? request["input"] as Record<string, unknown> : {};
  return { kind: "ask", requestId: message["request_id"], tool: request["tool_name"], input };
}

/** The answer to one `can_use_tool` request. */
export function qwenAskResponse(requestId: string, choice: "allow" | "deny"): string {
  return `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { behavior: choice } } })}\n`;
}

export class QwenAskSessionDriver extends TurnAgentSessionDriver {
  private readonly permissions: CallerPermissions;
  private asks = false;
  private child: SessionProcess | null = null;
  private inputEnded = false;

  constructor(options: TurnAgentDriverOptions & { permissionTimeoutMs?: number }) {
    const timeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    let note: (argv: readonly string[]) => void = () => {};
    let remember: (child: SessionProcess) => SessionProcess = (child) => child;
    super({
      ...options,
      profile: { ...options.profile, buildTurnCommand: (input) => { const argv = options.profile.buildTurnCommand(input); note(argv); return argv; } },
      spawnTurn: async (build, abandoned) => remember(await options.spawnTurn(build, abandoned)),
    });
    note = (argv) => { this.asks = qwenCommandAsks(argv); };
    remember = (child) => {
      this.child = child;
      if (!this.asks) return child;
      // The prompt goes in as an SDK message, and the input stays open for the answers until the result arrives.
      return new Proxy(child, { get(target, key) {
        if (key === "writeRaw") return (text: string) => target.writeRaw(qwenAskInput(text, timeoutMs));
        if (key === "endInput") return () => {};
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: "default", timeoutMs });
  }

  override handleHarnessLine(line: string): void {
    const control = this.asks && !this.settled ? parseQwenControl(line) : null;
    if (control === null) { super.handleHarnessLine(line); return; }
    if (control.kind === "result") { super.handleHarnessLine(line); this.child?.endInput(); return; }
    if (control.kind !== "ask") return;
    const child = this.child, turn = this.fsm.activeTurn;
    void this.permissions.ask(control.tool, control.input, line).then((choice) => {
      if (this.child === child && this.fsm.activeTurn === turn && !this.settled) child?.writeRaw(qwenAskResponse(control.requestId, choice));
    });
  }

  override handleCallerEnd(error?: unknown): void { this.inputEnded = true; super.handleCallerEnd(error); }

  override handleCallerLine(line: string): void {
    let decoded: unknown;
    try { decoded = JSON.parse(line); } catch { super.handleCallerLine(line); return; }
    const type = typeof decoded === "object" && decoded !== null ? (decoded as { type?: unknown }).type : undefined;
    if (this.finished || (type !== "permission_decision" && type !== "permission_response")) {
      // An interrupt stops the turn's process: nothing pending can be answered after it.
      if (type === "interrupt") this.permissions.supersede();
      super.handleCallerLine(line);
      return;
    }
    const input = this.fsm.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: this.capabilities,
      hasActiveTurn: this.fsm.state === "turn_active", pendingRequestIds: this.permissions.ids(), shuttingDown: this.inputEnded });
    if (!parsed.ok || parsed.message.type !== "permission_decision") {
      this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, false, parsed.ok ? "malformed" : parsed.reason));
      return;
    }
    this.permissions.decide(input, parsed.message);
  }

  protected override clearTimers(): void { this.permissions.supersede(); super.clearTimers(); }

  protected override completeTurn(outcome: SessionChildOutcome): void {
    this.permissions.supersede();
    this.child = null;
    super.completeTurn(outcome);
  }
}
