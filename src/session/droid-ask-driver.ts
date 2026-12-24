/**
 * The permission channel of a droid session.
 *
 * `droid exec` with the stream-json output, which every other turn runs,
 * fixes its autonomy at spawn and asks nobody. On its JSON-RPC wire
 * (`--input-format stream-jsonrpc`, droid-ask.ts) the worker sends a
 * `droid.request_permission` request before a tool call its autonomy
 * level does not allow by itself.
 *
 * A turn at `--auto low` without `--permission-policy deny` or `--tools
 * none` therefore runs on that wire: one process per turn as before, the
 * same environment, settings file and home, the session opened with
 * `droid.initialize_session` or reopened with `droid.load_session`, the
 * prompt sent as `droid.add_user_message`, and each request bridged to
 * `permission_request` and `permission_decision` (caller-permissions.ts).
 * The session runs at Droid's autonomy level `off`, its normal mode, so
 * the asking rule holds (asking-rule.ts): an edit and a command ask, and
 * Droid's reading tools run by themselves.
 *
 * What the turn did is rendered in the stream-json wire the turn engine
 * reads, so the engine's parse, the registry record and the end path are
 * unchanged. Every other turn is the plain turn driver's.
 */
import { randomUUID } from "node:crypto";
import { CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS } from "./caller-permissions.js";
import { DroidStreamRenderer, droidAskPlan, droidOpenRequest, droidPermissionResponse, droidRequest, droidSettingsRequest, parseDroidRpcLine, type DroidAskPlan, type DroidToolUse } from "./droid-ask.js";
import { parseDroidSessionTurn } from "./droid-session.js";
import type { SessionChildOutcome, SessionProcess } from "./process.js";
import { buildEvent, buildInputAck, parseInputLine } from "./protocol.js";
import { TurnAgentSessionDriver } from "./turn-driver.js";
import type { TurnAgentDriverOptions } from "./turn-driver-types.js";

/** How long the worker may take to exit after its input closed, before it is stopped. */
const WORKER_EXIT_MS = 3_000;

/** Whether a session with these settings runs its turns on the JSON-RPC wire. */
export function droidAsks(options: { autonomy: string; denyPolicy?: boolean | undefined; tools?: string | undefined }): boolean {
  return options.autonomy === "low" && options.denyPolicy !== true && options.tools !== "none";
}

interface DroidAskTurn {
  plan: DroidAskPlan;
  child: SessionProcess;
  text: string;
  /** The ids of the requests in flight, by what they are. */
  openId: string | null;
  settingsId: string | null;
  promptId: string | null;
  renderer: DroidStreamRenderer | null;
  done: boolean;
}

export class DroidAskSessionDriver extends TurnAgentSessionDriver {
  private readonly permissions: CallerPermissions;
  private plan: DroidAskPlan | null = null;
  private turn: DroidAskTurn | null = null;
  private lastTurnAsked = false;
  private inputEnded = false;
  /** The turn is over and codemux stopped the worker: its exit status says nothing about the turn. */
  private workerStopped = false;

  constructor(options: TurnAgentDriverOptions & { permissionTimeoutMs?: number; permissionPolicy?: "default" | "deny" }) {
    const asks = droidAsks({ autonomy: options.autonomy, denyPolicy: options.permissionPolicy === "deny", tools: options.tools });
    let note: (plan: DroidAskPlan | null) => void = () => {};
    /** Whether the turn whose output is being read ran on the JSON-RPC wire. */
    let asked: () => boolean = () => false;
    let begin: (child: SessionProcess) => SessionProcess = (child) => child;
    super({
      ...options,
      profile: { ...options.profile, buildTurnCommand: (input) => {
        const argv = options.profile.buildTurnCommand(input);
        const plan = asks ? droidAskPlan(argv) : null;
        note(plan);
        return plan?.argv ?? argv;
      },
      // A print turn without a Factory login resumes by --fork, under a new id (droid-driver.ts). The wire reopens the
      // session itself (droid.load_session), so an asking turn answers under the id it resumed.
      ...(options.profile.forkedSessionId === undefined ? {} : { forkedSessionId: (stdout: string) => (asked() ? null : options.profile.forkedSessionId!(stdout)) }),
      parseTurnOutput: (stdout, knownSessionId, context) => {
        if (!asked()) return options.profile.parseTurnOutput!(stdout, knownSessionId, context);
        const parsed = parseDroidSessionTurn(stdout, { knownSessionId, forked: false });
        return { answer: parsed.answer, usage: parsed.usage, modelEffective: null, sessionId: parsed.sessionId, noSessionId: parsed.noSessionId,
          wrongSession: parsed.wrongSession, noWire: parsed.noWire, failed: parsed.failed, failureReason: parsed.failureReason };
      } },
      spawnTurn: async (build, abandoned) => begin(await options.spawnTurn(build, abandoned)),
    });
    note = (plan) => { this.plan = plan; };
    asked = () => this.lastTurnAsked;
    begin = (child) => {
      const plan = this.plan;
      this.plan = null;
      this.lastTurnAsked = plan !== null;
      // A move's command (turn-driver-move.ts) is no JSON-RPC turn.
      if (plan === null) return child;
      const turn: DroidAskTurn = { plan, child, text: "", openId: null, settingsId: null, promptId: null, renderer: null, done: false };
      this.turn = turn;
      this.workerStopped = false;
      // The engine's stdin carrier writes the prompt and closes the input. The wire keeps it open until the turn's end.
      return new Proxy(child, { get: (target, key) => {
        if (key === "writeRaw") return (text: string) => {
          turn.text = text;
          const open = droidOpenRequest(plan, options.cwd);
          turn.openId = open.id;
          return target.writeRaw(open.line);
        };
        if (key === "endInput") return () => {};
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    this.permissions = new CallerPermissions({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
    }, { autonomy: options.autonomy, policy: "default", timeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
  }

  override handleHarnessLine(line: string): void {
    const turn = this.turn;
    if (turn === null || this.settled) { super.handleHarnessLine(line); return; }
    const frame = parseDroidRpcLine(line);
    // A line that is no frame of the wire (a banner, a log line) is not part of the turn.
    if (frame === null || frame.kind === "other" || turn.done) return;
    if (frame.kind === "response") { this.response(turn, frame.id, frame.result, frame.error); return; }
    if (frame.kind === "ask") { this.ask(turn, frame.id, frame.toolUses, line); return; }
    if (turn.renderer === null) return;
    const rendered = turn.renderer.render(frame.notification);
    for (const text of rendered.lines) super.handleHarnessLine(text);
    if (rendered.done) this.endWorker(turn);
  }

  private response(turn: DroidAskTurn, id: string, result: Record<string, unknown> | null, error: string | null): void {
    if (id === turn.openId) {
      turn.openId = null;
      const sessionId = error === null && typeof result?.["sessionId"] === "string" ? result["sessionId"] : turn.plan.resumeId ?? null;
      if (error !== null || sessionId === null) { this.failWorker(turn, `Droid could not open the session: ${error ?? "its answer names no session id"}`); return; }
      turn.renderer = new DroidStreamRenderer(sessionId);
      super.handleHarnessLine(turn.renderer.init(this.options.cwd));
      // A reopened session keeps the level of its last turn: this turn's level is set again.
      if (turn.plan.resumeId !== undefined) { const settings = droidSettingsRequest(turn.plan); turn.settingsId = settings.id; turn.child.writeRaw(settings.line); return; }
      this.prompt(turn);
    } else if (id === turn.settingsId) {
      turn.settingsId = null;
      if (error !== null) { this.failWorker(turn, `Droid could not apply the session's settings: ${error}`); return; }
      this.prompt(turn);
    } else if (id === turn.promptId && error !== null) {
      this.failWorker(turn, `Droid refused the message: ${error}`);
    }
  }

  private prompt(turn: DroidAskTurn): void {
    const request = droidRequest("droid.add_user_message", { messageId: randomUUID(), text: turn.text });
    turn.promptId = request.id;
    turn.child.writeRaw(request.line);
  }

  /** One request can name several tool calls, and one answer covers them all: the caller is asked about each, and one deny declines the request. */
  private ask(turn: DroidAskTurn, id: string, toolUses: readonly DroidToolUse[], raw: string): void {
    const active = this.fsm.activeTurn;
    const current = (): boolean => this.turn === turn && this.fsm.activeTurn === active && !this.settled && !turn.done;
    // A request that names no tool call cannot be shown to the caller: it is declined.
    if (toolUses.length === 0 || this.finished) { turn.child.writeRaw(droidPermissionResponse(id, "deny")); return; }
    void Promise.all(toolUses.map((use) => this.permissions.ask(use.name, use.input, raw))).then((choices) => {
      if (current()) turn.child.writeRaw(droidPermissionResponse(id, choices.every((choice) => choice === "allow") ? "allow" : "deny"));
    });
  }

  /** The wire failed before the turn's end: the turn fails with this text, and the worker is stopped. */
  private failWorker(turn: DroidAskTurn, message: string): void {
    if (turn.done) return;
    this.emit(buildEvent(++this.seq, this.sessionIdOrEmpty(), "error", null, { fatal: false, source: "harness", message }));
    if (turn.renderer === null) turn.renderer = new DroidStreamRenderer(turn.plan.resumeId ?? "");
    for (const text of turn.renderer.render({ type: "error", message }).lines) super.handleHarnessLine(text);
    this.endWorker(turn);
  }

  /** The turn is over: the worker's input closes, and a worker that stays is stopped. */
  private endWorker(turn: DroidAskTurn): void {
    turn.done = true;
    this.permissions.supersede();
    turn.child.endInput();
    const timer = setTimeout(() => {
      if (this.turn !== turn) return;
      this.workerStopped = true;
      turn.child.requestStop();
    }, WORKER_EXIT_MS);
    timer.unref?.();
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
    const turn = this.turn;
    this.turn = null;
    super.completeTurn(turn !== null && turn.done && this.workerStopped ? { ...outcome, code: 0, signal: null } : outcome);
  }
}
