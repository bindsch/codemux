/** A scripted ACP server on a fake turn process, for the drivers that run
 * a session turn over ACP (acp-ask-driver.ts, acp-print-bridge.ts). The
 * test answers the driver's requests step by step: `serve` answers every
 * request written so far except the prompt, which stays open until
 * `finish`. */
import type { FakeTurnProcess } from "./session-turn-engine.js";

type Frame = Record<string, any>;

export class FakeAcpServer {
  private answered = 0;
  private promptId: number | string | null = null;
  private asks = 0;
  /** Every frame the driver wrote, in order. */
  readonly frames: Frame[] = [];

  constructor(
    private readonly child: FakeTurnProcess,
    private readonly line: (text: string) => void,
    readonly sessionId: string,
    private readonly capabilities: Frame = {},
  ) {}

  private read(): void {
    const all = this.child.wrote.join("").split("\n").filter(Boolean).map((text) => JSON.parse(text) as Frame);
    this.frames.splice(0, this.frames.length, ...all);
  }

  private send(frame: Frame): void { this.line(JSON.stringify({ jsonrpc: "2.0", ...frame })); }

  /** Answers the requests written since the last call; returns their methods. */
  serve(): string[] {
    this.read();
    const methods: string[] = [];
    for (const frame of this.frames.slice(this.answered)) {
      this.answered += 1;
      if (typeof frame.method !== "string") continue;
      methods.push(frame.method);
      if (frame.method === "initialize") this.send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: this.capabilities } });
      else if (frame.method === "session/new") this.send({ id: frame.id, result: { sessionId: this.sessionId } });
      else if (frame.method === "session/prompt") this.promptId = frame.id;
      else if (frame.id !== undefined) this.send({ id: frame.id, result: {} });
    }
    return methods;
  }

  /** The request of the given method the driver wrote, or undefined. */
  request(method: string): Frame | undefined { this.read(); return this.frames.find((frame) => frame.method === method); }

  update(update: Frame): void { this.send({ method: "session/update", params: { sessionId: this.sessionId, update } }); }

  /** Sends a permission request; returns its JSON-RPC id. */
  ask(toolCall: Frame, options: Frame[] = [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }]): string {
    const id = `ask-${++this.asks}`;
    this.send({ id, method: "session/request_permission", params: { sessionId: this.sessionId, toolCall, options } });
    return id;
  }

  /** The driver's answer to a permission request. */
  answer(id: string): Frame | undefined { this.read(); return this.frames.find((frame) => frame.id === id && frame.method === undefined); }

  finish(stopReason = "end_turn", extra: Frame = {}): void {
    if (this.promptId === null) throw new Error("no prompt is open");
    this.send({ id: this.promptId, result: { stopReason, ...extra } });
    this.promptId = null;
  }
}
