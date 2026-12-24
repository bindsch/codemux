// The codemux-side session capabilities, the same for every harness whose
// driver lacks them natively:
//
// - `user_during_turn: "queue"`: a `user` line sent while a turn runs is
//   acknowledged, echoed as `user_message` without a turn id, held, and
//   delivered as the next turn when the running one completes (Codex's
//   native rule).
// - `file_changes: "derived"`: `file_change` events computed from the
//   working directory (overlay-files.ts) after tool results and before
//   `turn_completed`.
// - `steer: "interrupt"`: a `steer` line sent while a turn runs is
//   acknowledged and echoed like a queued `user` line, the running turn is
//   interrupted through the driver's own `interrupt`, and the text runs as
//   the next turn of the same conversation, ahead of every queued `user`
//   line. What the interrupted turn had done, and what of it the harness
//   keeps in the conversation, follows the harness's interrupt rule. Steer
//   lines sent before that next turn starts join into one turn, in order,
//   separated by a blank line; the turn carries the first one's author.
//   In the first turn of a session most harnesses have not stored the
//   conversation yet, and an interrupt there ends the session or leaves
//   nothing to resume. For those (every agent outside `steerFirstTurn`)
//   a steer sent in the first turn does not interrupt: its text runs when
//   that turn completes.
//
// The overlay sits between the driver and the two ends of the stream. It is
// the driver's event sink, so it sees every event line in order, and it
// wraps the driver's caller-input entry points. The driver itself keeps its
// native rule (a mid-turn `user` line is `busy`), which the overlay relies
// on: a held line delivered a moment before the driver is idle again is
// answered `busy` and delivered again.
//
// Numbering: the overlay adds events and withholds the driver's second
// acknowledgement of a held line, so it numbers `seq` itself, in the order
// lines reach the caller. `input_seq` counts the caller's lines; the driver
// counts the lines it was handed, and the overlay maps one to the other.
import { buildEvent, buildInputAck, buildUserMessage, parseInputLine, type InputRejectionReason, type SessionCapabilities } from "./protocol.js";
import { MAX_INPUT_LINE_BYTES, MAX_PENDING_EVENTS, MAX_PENDING_EVENT_BYTES } from "./process-outbound.js";
import { diffWorkdir, snapshotWorkdir, type WorkdirSnapshot } from "./overlay-files.js";
import type { SessionDriver } from "./stdin-frame.js";
import type { SessionStreamSource } from "./meter.js";

type Sink = (line: string) => Promise<void> | void;
type CallerSide = Pick<SessionDriver, "handleCallerLine" | "handleCallerEnd">;

/** The hold's bounds, Codex's own (codex-driver-input.ts). */
export const OVERLAY_MAX_HELD_LINES = MAX_PENDING_EVENTS / 4;
export const OVERLAY_MAX_HELD_BYTES = MAX_PENDING_EVENT_BYTES / 2;
/** A delivered line the driver answers `busy` is delivered again after this
 * long, this many times: the driver emits `turn_completed` before its own
 * end-of-turn work is done. */
const REDELIVER_MS = 50;
const REDELIVER_LIMIT = 600;
/** The least time between two working-directory scans inside a turn. */
const SCAN_INTERVAL_MS = 1_000;

/** What `session_started` reports once the overlay is in place. Native
 * values stay as they are; only a `false` is raised. */
export function overlaySessionCapabilities(native: SessionCapabilities, meter?: { usage: boolean; deltas: boolean } | null): SessionCapabilities {
  return {
    ...native,
    // The session's provider meter (meter.ts), on a provider override only.
    usage_stream: native.usage_stream || meter?.usage === true,
    deltas: native.deltas || meter?.deltas === true,
    user_during_turn: native.user_during_turn === false && native.live_input ? "queue" : native.user_during_turn,
    steer: steersByInterrupt(native) ? "interrupt" : native.steer,
    file_changes: native.file_changes === false ? "derived" : native.file_changes,
  };
}

/** Whether codemux steers this driver by interrupt and a next turn. */
const steersByInterrupt = (native: SessionCapabilities): boolean =>
  native.steer === false && native.interrupt && native.live_input && native.user_during_turn === false;

const HEAD = /^\{"seq":\d+,("ts":"[^"]*","session_id":("(?:[^"\\]|\\.)*"),"type":"([a-z_]+)")/;
const ACK = /^("ts":"[^"]*","session_id":"(?:[^"\\]|\\.)*","type":"[a-z_]+","raw":null,"input_seq":)(\d+)/;
const QUEUE_CAPS: SessionCapabilities = {
  live_input: true, user_during_turn: "queue", steer: false, interrupt: true, permissions: false,
  deltas: false, file_changes: false, usage_stream: false, resume: true,
};

const STEER_CAPS: SessionCapabilities = { ...QUEUE_CAPS, steer: "interrupt" };

interface Held { line: string; callerSeq: number; bytes: number; attempts: number; steer?: { text: string; author: string | undefined } }
const userLineOf = (text: string, author: string | undefined): string => JSON.stringify({ type: "user", text, ...(author === undefined ? {} : { author }) });

export class SessionOverlay {
  private readonly out: Sink;
  private readonly cwd: string;
  private readonly queueInput: boolean;
  private readonly steerInput: boolean;
  private readonly deriveFiles: boolean;
  /** Driver seqs of the interrupts codemux sent for a steer: their
   * acknowledgements are not the caller's. */
  private readonly steerInterrupts = new Set<number>();
  /** Whether the open turn already got its steer interrupt. */
  private steerInterrupted = false;
  private readonly steerFirstTurn: boolean;
  private turnsCompleted = 0;
  private closing = false;
  private driver: CallerSide | null = null;
  private chain: Promise<void> = Promise.resolve();
  private outSeq = 0;
  private sessionId = "";
  private ended = false;
  // Input side.
  private callerSeq = 0;
  private driverSeq = 0;
  private readonly callerSeqOf = new Map<number, number>();
  /** Driver seqs whose acknowledgement and echo the caller already has. */
  private readonly delivered = new Map<number, Held>();
  /** The driver seq of a forwarded `user` line whose verdict is not in yet. */
  private awaiting: number | null = null;
  private turnOpen = false;
  /** The open turn's id, from `turn_started` to `turn_completed`. */
  private turnId: string | null = null;
  private readonly meter: SessionStreamSource | null;
  private readonly held: Held[] = [];
  private pendingEnd: { error?: unknown } | null = null;
  // File side.
  private baseline: Promise<WorkdirSnapshot> | null = null;
  private readonly reported = new Map<string, string>();
  private scanning = false;
  private lastScan = 0;
  private warnedTruncated = false;
  /** Derived events found by a scan and not yet written. */
  private unwritten: { type: "file_change" | "warning"; fields: Record<string, unknown> }[] = [];

  constructor(options: { cwd: string; native: SessionCapabilities; sink: Sink; meter?: SessionStreamSource | null; steerFirstTurn?: boolean }) {
    this.steerFirstTurn = options.steerFirstTurn === true;
    this.meter = options.meter ?? null;
    // The meter reports between `turn_started` and `turn_completed`; usage read later belongs to no open turn.
    this.meter?.attach?.({
      usage: (usage) => this.inject("usage", () => ({ turn_id: this.turnId, usage })),
      delta: (delta) => this.inject("assistant_delta", () => (this.turnId === null ? null : { delta, turn_id: this.turnId })),
    });
    this.out = options.sink;
    this.cwd = options.cwd;
    this.queueInput = options.native.user_during_turn === false && options.native.live_input;
    this.steerInput = steersByInterrupt(options.native);
    this.deriveFiles = options.native.file_changes === false;
  }

  /** The event sink handed to the driver. */
  readonly sink = (line: string): Promise<void> => this.enqueue(() => this.onEvent(line));

  /** Puts the overlay in front of the driver's two caller-input entry
   * points, on the driver object itself, so every holder of the driver
   * reaches them through the overlay. */
  install(driver: CallerSide): void {
    this.driver = { handleCallerLine: driver.handleCallerLine.bind(driver), handleCallerEnd: driver.handleCallerEnd.bind(driver) };
    driver.handleCallerLine = (line: string) => this.callerLine(line);
    driver.handleCallerEnd = (error?: unknown) => this.callerEnd(error);
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.chain.then(step);
    // A failed write is the driver queue's to report; later steps still run.
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async write(line: string): Promise<void> {
    await this.out(line.replace(/^\{"seq":\d+/, `{"seq":${++this.outSeq}`));
  }

  /** Writes one codemux event in stream order. `fields` may be a function
   * read when the event's turn comes: null then drops the event. */
  private inject(type: Parameters<typeof buildEvent>[2], fields: Record<string, unknown> | (() => Record<string, unknown> | null)): void {
    void this.enqueue(async () => {
      const resolved = typeof fields === "function" ? fields() : fields;
      if (!this.ended && resolved !== null) await this.write(buildEvent(0, this.sessionId, type, null, resolved));
    });
  }

  private async onEvent(line: string): Promise<void> {
    const head = HEAD.exec(line);
    if (head === null) { await this.write(line); return; }
    const type = head[3] as string;
    try { this.sessionId = JSON.parse(head[2] as string) as string; } catch { /* keep the last id */ }
    if (type === "input_accepted" || type === "input_rejected" || type === "user_message") {
      const rest = line.slice(line.indexOf(",") + 1);
      const ack = ACK.exec(rest);
      const driverSeq = ack === null ? null : Number(ack[2]);
      if (driverSeq !== null && ack !== null) {
        if (this.steerInterrupts.delete(driverSeq)) {
          // A refused interrupt leaves the turn running: the text then runs when that turn ends by itself.
          if (type === "input_rejected" && this.turnOpen) {
            await this.write(buildEvent(0, this.sessionId, "warning", null, { message:
              `the running turn could not be interrupted for the steer (${/"reason":"([a-z_]+)"/.exec(line)?.[1] ?? "unknown"}); its text runs as the next turn` }));
          }
          return;
        }
        if (this.settleDelivered(driverSeq, type, line)) return;
        const callerSeq = this.callerSeqOf.get(driverSeq) ?? driverSeq;
        line = `{"seq":0,${ack[1]}${callerSeq}${rest.slice(ack[0].length)}`;
        if (type !== "user_message" && this.awaiting === driverSeq) {
          this.awaiting = null;
          if (type === "input_accepted") this.turnOpen = true; else this.drainSoon();
        }
      }
      await this.write(line);
      return;
    }
    if (type === "session_started") {
      const event = JSON.parse(line) as { capabilities?: SessionCapabilities };
      if (event.capabilities !== undefined) {
        event.capabilities = overlaySessionCapabilities(event.capabilities, this.meter?.streams);
        line = JSON.stringify(event);
      }
    } else if (type === "turn_started") {
      this.turnOpen = true;
      this.steerInterrupted = false;
      // A steer accepted while this turn was being opened.
      if (this.held[0]?.steer !== undefined) setImmediate(() => this.interruptForSteer());
      const named = /"turn_id":("(?:[^"\\]|\\.)*")/.exec(line)?.[1];
      this.turnId = named === undefined ? null : JSON.parse(named) as string;
      if (this.deriveFiles) { this.reported.clear(); this.lastScan = Date.now(); this.baseline = snapshotWorkdir(this.cwd); }
    } else if (type === "tool_result") {
      if (this.deriveFiles && this.baseline !== null && !this.scanning && Date.now() - this.lastScan >= SCAN_INTERVAL_MS) {
        void this.scan().then(() => this.enqueue(() => this.flushDerived()));
      }
    } else if (type === "turn_completed") {
      if (this.deriveFiles && this.baseline !== null) {
        await this.scan();
        await this.flushDerived();
        this.baseline = null;
      }
      await this.write(line);
      this.turnsCompleted += 1;
      this.turnOpen = false;
      this.turnId = null;
      this.drainSoon();
      return;
    } else if (type === "session_ended") {
      if (this.held.length > 0) {
        await this.write(buildEvent(0, this.sessionId, "warning", null, { message: this.droppedNotice("the session ended") }));
        this.held.length = 0;
      }
      await this.write(line);
      this.ended = true;
      this.meter?.attach?.(null);
      return;
    }
    await this.write(line);
  }

  private async flushDerived(): Promise<void> {
    const batch = this.unwritten;
    this.unwritten = [];
    if (this.ended) return;
    for (const entry of batch) await this.write(buildEvent(0, this.sessionId, entry.type, null, entry.fields));
  }

  /** Finds the changed files not yet reported in this turn. */
  private async scan(): Promise<void> {
    const baseline = this.baseline;
    if (baseline === null) return;
    while (this.scanning) await new Promise((done) => setTimeout(done, 10));
    this.scanning = true;
    try {
      const before = await baseline;
      const after = await snapshotWorkdir(this.cwd);
      this.lastScan = Date.now();
      if ((before.truncated || after.truncated) && !this.warnedTruncated) {
        this.warnedTruncated = true;
        this.unwritten.push({ type: "warning", fields: { message: "the working directory holds more files than the file-change scan compares; changes past that bound are not reported" } });
      }
      for (const change of diffWorkdir(before, after)) {
        if (this.reported.get(change.path) === change.action) continue;
        this.reported.set(change.path, change.action);
        this.unwritten.push({ type: "file_change", fields: { path: change.path, action: change.action, derived: true } });
      }
    } finally { this.scanning = false; }
  }

  private droppedNotice(why: string): string {
    return `${this.held.length} queued user input(s) were not delivered because ${why} (input_seq ${this.held.map((entry) => entry.callerSeq).join(", ")})`;
  }

  /** The driver's own answer to a line the overlay delivered from the hold.
   * True when the event is withheld from the caller. */
  private settleDelivered(driverSeq: number, type: string, line: string): boolean {
    const entry = this.delivered.get(driverSeq);
    if (entry === undefined) return false;
    if (type === "user_message") { this.delivered.delete(driverSeq); return true; }
    if (this.awaiting === driverSeq) this.awaiting = null;
    if (type === "input_accepted") { this.turnOpen = true; this.settleEnd(); return true; }
    this.delivered.delete(driverSeq);
    const reason = (/"reason":"([a-z_]+)"/.exec(line)?.[1] ?? "unknown") as InputRejectionReason | "unknown";
    // The session is ending: the line goes back to the hold, and the end
    // names it with the others that were not delivered.
    if (reason === "shutting_down") { this.held.unshift(entry); return true; }
    if (reason === "busy" && entry.attempts < REDELIVER_LIMIT) {
      entry.attempts += 1;
      this.held.unshift(entry);
      setTimeout(() => this.drain(), REDELIVER_MS);
      return true;
    }
    this.inject("error", { fatal: false, source: "codemux",
      message: `the queued user input (input_seq ${entry.callerSeq}) was refused when it was delivered: ${reason}` });
    this.drainSoon();
    return true;
  }

  private drainSoon(): void { setImmediate(() => this.drain()); }

  private drain(): void {
    if (this.ended || this.turnOpen || this.awaiting !== null || this.driver === null) return;
    const next = this.held.shift();
    if (next === undefined) { this.settleEnd(); return; }
    const driverSeq = ++this.driverSeq;
    this.callerSeqOf.set(driverSeq, next.callerSeq);
    this.delivered.set(driverSeq, next);
    this.awaiting = driverSeq;
    this.driver.handleCallerLine(next.line);
  }

  private settleEnd(): void {
    if (this.pendingEnd === null || this.held.length > 0 || this.driver === null) return;
    const end = this.pendingEnd;
    this.pendingEnd = null;
    this.driver.handleCallerEnd(end.error);
  }

  private forward(line: string, callerSeq: number, user: boolean): void {
    const driverSeq = ++this.driverSeq;
    this.callerSeqOf.set(driverSeq, callerSeq);
    if (user) this.awaiting = driverSeq;
    (this.driver as CallerSide).handleCallerLine(line);
  }

  private callerLine(line: string): void {
    if (line.trim() === "") { (this.driver as CallerSide).handleCallerLine(line); return; }
    const callerSeq = ++this.callerSeq;
    let type: unknown;
    try { type = (JSON.parse(line) as { type?: unknown } | null)?.type; } catch { type = undefined; }
    if (type === "shutdown") this.closing = true;
    if (type === "steer" && this.steerInput && !this.closing && !this.ended && this.pendingEnd === null) { this.steerLine(line, callerSeq); return; }
    if (type === "shutdown" && this.held.length > 0) {
      this.inject("warning", { message: this.droppedNotice("the caller asked for shutdown") });
      this.held.length = 0;
    }
    const busy = this.turnOpen || this.awaiting !== null || this.held.length > 0;
    if (!this.queueInput || type !== "user" || !busy || this.ended || this.pendingEnd !== null) {
      this.forward(line, callerSeq, type === "user");
      return;
    }
    const parsed = parseInputLine(line, { capabilities: QUEUE_CAPS, hasActiveTurn: true, pendingRequestIds: new Set(), shuttingDown: false });
    const bytes = Buffer.byteLength(line);
    const reject = (reason: InputRejectionReason): void => {
      void this.enqueue(async () => { if (!this.ended) await this.write(buildInputAck(0, this.sessionId, callerSeq, false, reason)); });
    };
    if (!parsed.ok) { reject(parsed.reason); return; }
    if (parsed.message.type !== "user") { reject("malformed"); return; }
    if (this.held.length >= OVERLAY_MAX_HELD_LINES ||
        this.held.reduce((sum, entry) => sum + entry.bytes, bytes) > OVERLAY_MAX_HELD_BYTES) { reject("busy"); return; }
    const message = parsed.message;
    this.held.push({ line, callerSeq, bytes, attempts: 0 });
    void this.enqueue(async () => {
      if (this.ended) return;
      await this.write(buildInputAck(0, this.sessionId, callerSeq, true));
      await this.write(buildUserMessage(0, this.sessionId, callerSeq, message.text, message.author, null));
    });
    // The running turn may have completed while this line was on its way.
    this.drainSoon();
  }

  /** A `steer` line: its text becomes the next turn, and the running turn
   * is interrupted. */
  private steerLine(line: string, callerSeq: number): void {
    const active = this.turnOpen || this.awaiting !== null;
    const parsed = parseInputLine(line, { capabilities: STEER_CAPS, hasActiveTurn: active, pendingRequestIds: new Set(), shuttingDown: false });
    const reject = (reason: InputRejectionReason): void => {
      void this.enqueue(async () => { if (!this.ended) await this.write(buildInputAck(0, this.sessionId, callerSeq, false, reason)); });
    };
    if (!parsed.ok) { reject(parsed.reason); return; }
    if (parsed.message.type !== "steer") { reject("malformed"); return; }
    const { text, author } = parsed.message;
    // The steer text waiting at the head of the hold, if any, takes this one too.
    const waiting = this.held[0]?.steer === undefined ? null : this.held[0];
    const steer = waiting === null ? { text, author } : { text: `${waiting.steer!.text}\n\n${text}`, author: waiting.steer!.author };
    const userLine = userLineOf(steer.text, steer.author);
    const bytes = Buffer.byteLength(userLine);
    const others = waiting === null ? this.held : this.held.slice(1);
    if ((waiting === null && this.held.length >= OVERLAY_MAX_HELD_LINES) || bytes > MAX_INPUT_LINE_BYTES ||
        others.reduce((sum, entry) => sum + entry.bytes, bytes) > OVERLAY_MAX_HELD_BYTES) { reject("busy"); return; }
    if (waiting === null) this.held.unshift({ line: userLine, callerSeq, bytes, attempts: 0, steer });
    else Object.assign(waiting, { line: userLine, bytes, steer });
    void this.enqueue(async () => {
      if (this.ended) return;
      await this.write(buildInputAck(0, this.sessionId, callerSeq, true));
      await this.write(buildUserMessage(0, this.sessionId, callerSeq, text, author, null));
    });
    this.interruptForSteer();
    // The running turn may have completed while this line was on its way.
    this.drainSoon();
  }

  private interruptForSteer(): void {
    if (!this.turnOpen || this.steerInterrupted || this.ended || this.driver === null || this.held[0]?.steer === undefined) return;
    if (this.turnsCompleted === 0 && !this.steerFirstTurn) return;
    this.steerInterrupted = true;
    const driverSeq = ++this.driverSeq;
    this.steerInterrupts.add(driverSeq);
    this.driver.handleCallerLine(JSON.stringify({ type: "interrupt" }));
  }

  private callerEnd(error?: unknown): void {
    if (error === undefined && this.held.length > 0 && !this.ended) { this.pendingEnd = {}; return; }
    if (this.held.length > 0) {
      this.inject("warning", { message: this.droppedNotice("the caller's input failed") });
      this.held.length = 0;
    }
    (this.driver as CallerSide).handleCallerEnd(error);
  }
}
