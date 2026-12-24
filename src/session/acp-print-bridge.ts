/**
 * An ACP turn in place of a print-mode turn, for the Kimi and OpenCode
 * session drivers.
 *
 * Both drivers run one headless process per turn and read its print wire
 * (Kimi's `--output-format stream-json`, OpenCode's `run --format json`).
 * Neither wire carries a permission request: the harness asks only over
 * ACP (`kimi acp`, `opencode acp`). At `--auto low` (acp-ask-mode.ts) the
 * turn's process is therefore the ACP server, and this bridge stands
 * between it and the driver:
 *
 * - it replaces the turn's command with the ACP server's (`plan`), keeping
 *   every environment assignment in front of it, and runs the ACP turn
 *   (acp-ask.ts) with the prompt the print command carried;
 * - it hands each `session/request_permission` to the caller as
 *   `permission_request` and answers with the caller's
 *   `permission_decision` (caller-permissions.ts);
 * - it renders what the turn did in the driver's own print wire
 *   (`render`): assistant text, tool calls and results, the session id,
 *   the turn's usage. The driver reads those lines as it reads a print
 *   turn's, so its state machine, registry record, private home and usage
 *   accounting are unchanged. The `raw` of the events it emits for them is
 *   the rendered line, not an ACP frame.
 *
 * When the prompt's result is in, the server's input is closed. A server
 * that is still running a moment later is stopped, and the turn's exit
 * status is then reported as a normal exit: the result was already read.
 */
import type { AutonomyLevel } from "../types.js";
import { ACP_END_REASONS, AcpAskTurn, acpChunkText } from "./acp-ask.js";
import { acpPermissionSubject, CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import type { SessionChildOutcome } from "./process.js";
import { parseInputLine, type InputRejectionReason, type SessionCapabilities } from "./protocol.js";

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {});

/** How long a server may take to exit after its input closed, before it is stopped. */
const SERVER_EXIT_MS = 3_000;

export interface AcpPrintCall { id: string; name: string; input: JsonObject; kind: string | null }

/** What the ACP turn replaces a print command with. */
export interface AcpPrintPlan {
  /** The ACP server's command, with the print command's environment assignments. */
  argv: string[];
  /** The prompt, when the print command carried it (Kimi's `--prompt`). */
  prompt?: string;
  /** The native session id the print command resumed. */
  resumeId?: string;
  /** Settings the print command named as flags, sent as ACP requests. */
  configure?(call: (method: string, params: JsonObject) => Promise<JsonObject>): Promise<void>;
  /** Read after the prompt's result, before the closing lines are rendered. */
  usage?(sessionId: string): JsonObject | null;
}

/** One harness's print wire. Every method returns whole lines. */
export interface AcpPrintRenderer {
  /** The session id is known (before the prompt is sent). */
  session(sessionId: string): string[];
  /** One finished block of assistant text. */
  text(sessionId: string, text: string): string[];
  toolCall(sessionId: string, call: AcpPrintCall): string[];
  toolResult(sessionId: string, call: AcpPrintCall, output: unknown, isError: boolean): string[];
  /** The turn ended normally. `usage` is the plan's reading, else the prompt result's own `usage`. */
  end(sessionId: string, usage: JsonObject | null): string[];
  /** The turn failed with this text. `sessionId` is null when the server named none. */
  error(sessionId: string | null, message: string): string[];
}

export interface AcpPrintBridgeOptions {
  label: string;
  idPattern: RegExp;
  cwd: string;
  autonomy: AutonomyLevel;
  permissionTimeoutMs?: number | undefined;
  /** The ACP plan for a print command, or null when this command keeps the print mode. */
  plan(argv: readonly string[]): AcpPrintPlan | null;
  render: AcpPrintRenderer;
}

/** The driver's side: its event stream and its print-wire reader. */
export interface AcpPrintBridgeHost {
  emit(build: (seq: number, sessionId: string) => string): void;
  ack(inputSeq: number, ok: boolean, reason?: InputRejectionReason): void;
  /** One rendered line, read as a line of the turn's process. */
  line(line: string): void;
}

/** The part of a turn's process the bridge uses. */
export interface AcpPrintChild {
  writeRaw(text: string): { ok: boolean };
  endInput(): void;
  requestStop(): void;
  readonly exited: Promise<SessionChildOutcome>;
}

/** The open ACP turn: its dialogue, the session id once known, the text and the tool calls not yet rendered. */
interface BridgeTurn { acp: AcpAskTurn; child: AcpPrintChild; sessionId: string | null; text: string; calls: Map<string, AcpPrintCall>; done: boolean }

export class AcpPrintBridge {
  private host: AcpPrintBridgeHost | null = null;
  private readonly permissions: CallerPermissions;
  private turn: BridgeTurn | null = null;
  private draining = false;

  constructor(private readonly options: AcpPrintBridgeOptions) {
    this.permissions = new CallerPermissions({
      emit: (build) => this.host?.emit(build),
      ack: (input, ok, reason) => this.host?.ack(input, ok, reason),
    }, { autonomy: options.autonomy, policy: "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
  }

  /** Set once the driver exists. */
  attach(host: AcpPrintBridgeHost): void { this.host = host; }

  /** The driver's spawn with the ACP turn inside. `stdinPrompt`: the driver
   * writes the prompt to the process's input (OpenCode); otherwise the
   * print command carried it and the turn starts with the process. */
  async spawn<C extends AcpPrintChild>(spawn: (argv: string[]) => Promise<C>, argv: string[], stdinPrompt: boolean): Promise<C> {
    const plan = this.options.plan(argv);
    if (plan === null) return spawn(argv);
    const child = await spawn(plan.argv);
    const bridge = this;
    let stopped = false;
    void child.exited.then(() => this.ended(child));
    const proxied = new Proxy(child, { get(target, key) {
      // The driver closes the input at once; the ACP turn closes it after the prompt's result.
      if (key === "endInput") return () => {};
      if (key === "writeRaw") return (text: string) => { bridge.start(target, plan, text, () => { stopped = true; }); return { ok: true }; };
      // An interrupt stops the process: nothing pending can be answered after it.
      if (key === "requestStop") return () => { bridge.permissions.supersede(); target.requestStop(); };
      if (key === "exited") return target.exited.then((outcome) => (stopped ? { ...outcome, code: 0, signal: null } : outcome));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    if (!stdinPrompt) this.start(child, plan, plan.prompt ?? "", () => { stopped = true; });
    return proxied;
  }

  private start(child: AcpPrintChild, plan: AcpPrintPlan, text: string, markStopped: () => void): void {
    const render = this.options.render;
    const current = (): boolean => this.turn === turn && !turn.done;
    const lines = (list: string[]): void => { for (const line of list) this.host?.line(line); };
    const flush = (): void => {
      if (turn.text !== "" && turn.sessionId !== null) lines(render.text(turn.sessionId, turn.text));
      turn.text = "";
    };
    // `answered`: the prompt's result was read, so a stop of the server is not the turn's failure.
    const finish = (answered: boolean): void => {
      turn.done = true;
      this.permissions.supersede();
      turn.acp.close();
      child.endInput();
      const timer = setTimeout(() => { if (this.turn === turn) { if (answered) markStopped(); child.requestStop(); } }, SERVER_EXIT_MS);
      timer.unref?.();
    };
    const fail = (error: Error): void => {
      if (!current()) return;
      flush();
      lines(render.error(turn.sessionId ?? plan.resumeId ?? null, error.message));
      finish(false);
    };
    const acp: AcpAskTurn = new AcpAskTurn({
      label: this.options.label, cwd: this.options.cwd, idPattern: this.options.idPattern, resumeId: plan.resumeId,
      write: (line) => child.writeRaw(line).ok,
      current,
      onSession: (id) => { turn.sessionId = id; lines(render.session(id)); },
      ...(plan.configure === undefined ? {} : { configure: (call) => plan.configure!(call) }),
      onUpdate: (update) => {
        const id = turn.sessionId;
        if (id === null) return;
        const chunk = acpChunkText(update);
        if (chunk !== null) { turn.text += chunk; return; }
        if (typeof update.toolCallId !== "string") return;
        if (update.sessionUpdate === "tool_call") {
          flush();
          const call: AcpPrintCall = { id: update.toolCallId, name: String(update.title ?? update.kind ?? "tool"), input: announcedInput(update), kind: typeof update.kind === "string" ? update.kind : null };
          turn.calls.set(call.id, call);
          lines(render.toolCall(id, call));
        } else if (update.sessionUpdate === "tool_call_update") {
          const call = turn.calls.get(update.toolCallId);
          if (call === undefined) return;
          if (update.rawInput !== undefined) call.input = object(update.rawInput);
          if (update.status !== "completed" && update.status !== "failed") return;
          turn.calls.delete(call.id);
          lines(render.toolResult(id, call, update.rawOutput ?? update.content ?? null, update.status === "failed"));
        }
      },
      ask: (request) => {
        if (this.draining) return "deny";
        const subject = acpPermissionSubject(request.toolCall);
        // A request that names no arguments gets those of the call's announcement, as `rawInput`.
        const announced = turn.calls.get(String(request.toolCall["toolCallId"]));
        const input = request.toolCall["rawInput"] === undefined && announced !== undefined ? { ...subject.input, rawInput: announced.input } : subject.input;
        // The call's own title names the tool where the request's does not (OpenCode titles a request with the path it asks about).
        return this.permissions.ask(announced?.name ?? subject.tool, input, request.raw);
      },
      onFailure: fail,
    });
    const turn: BridgeTurn = { acp, child, sessionId: null, text: "", calls: new Map<string, AcpPrintCall>(), done: false };
    this.turn = turn;
    void acp.run(text).then((result) => {
      if (result === null || !current() || turn.sessionId === null) return;
      const id = turn.sessionId;
      flush();
      // A call the server never finished has no result to show: the print wire still closes it.
      for (const call of turn.calls.values()) lines(render.toolResult(id, call, null, true));
      turn.calls.clear();
      const reason = String(result.stopReason);
      if (ACP_END_REASONS.includes(reason)) lines(render.end(id, plan.usage?.(id) ?? (result.usage === undefined ? null : object(result.usage))));
      else lines(render.error(id, `${this.options.label} ACP stopped with ${reason}`));
      finish(true);
    }, (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
  }

  private ended(child: AcpPrintChild): void {
    const turn = this.turn;
    if (turn === null || turn.child !== child) return;
    this.turn = null;
    turn.done = true;
    this.permissions.supersede();
    turn.acp.close();
  }

  /** One stdout line of the turn's process. True when the process is an ACP server, whose lines are the bridge's. */
  handleLine(line: string): boolean {
    const turn = this.turn;
    if (turn === null) return false;
    turn.acp.handleLine(line);
    return true;
  }

  /** One caller line. True when it was a permission decision, which the bridge answers. */
  callerLine(line: string, context: { nextInputSeq(): number; capabilities: SessionCapabilities; hasActiveTurn: boolean; shuttingDown: boolean }): boolean {
    let value: unknown;
    try { value = JSON.parse(line); } catch { return false; }
    const type = value !== null && typeof value === "object" ? (value as { type?: unknown }).type : undefined;
    if (type !== "permission_decision" && type !== "permission_response") return false;
    const input = context.nextInputSeq();
    const parsed = parseInputLine(line, { capabilities: context.capabilities, hasActiveTurn: context.hasActiveTurn,
      pendingRequestIds: this.permissions.ids(), shuttingDown: context.shuttingDown });
    if (!parsed.ok || parsed.message.type !== "permission_decision") this.host?.ack(input, false, parsed.ok ? "malformed" : parsed.reason);
    else this.permissions.decide(input, parsed.message);
    return true;
  }

  /** The session is ending: nothing pending can be answered, and a request that arrives while the open turn drains is denied. */
  shutdown(): void { this.draining = true; this.permissions.supersede(); }
}

/** A tool call's arguments as announced: `rawInput`, else the JSON object its one text block spells (Kimi 2.10.0). */
function announcedInput(update: JsonObject): JsonObject {
  if (update.rawInput !== undefined) return object(update.rawInput);
  const blocks = Array.isArray(update.content) ? update.content : [];
  const text = blocks.length === 1 ? object(object(blocks[0]).content).text : undefined;
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return {};
  try { return object(JSON.parse(text)); } catch { return {}; }
}

/** The text of an ACP tool result's content blocks, or the JSON of anything else. */
export function acpOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const parts = output.map((block) => {
      const content = object(object(block).content);
      return typeof content.text === "string" ? content.text : null;
    });
    if (parts.length > 0 && parts.every((part) => part !== null)) return parts.join("\n");
  }
  return output === null || output === undefined ? "" : JSON.stringify(output);
}
