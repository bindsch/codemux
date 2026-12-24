/**
 * One turn of a harness's ACP server, for the session drivers that run a
 * turn over ACP so the harness's `session/request_permission` reaches the
 * caller (Kimi, OpenCode, Goose, OpenHands at `--auto low`).
 *
 * The framing, the bounds and the permission answer are the transport the
 * Gemini and Cline drivers already use (gemini-acp.ts). This module adds
 * what the four share on top of it: a harness name in the error texts, a
 * request the transport has no method for (`session/set_mode`,
 * `session/set_config_option`), and the order of one turn: initialize,
 * open or reopen the session, configure it, prompt.
 *
 * A session is reopened with `session/resume` where the harness's
 * `initialize` answer offers it, which sends no replay of the history;
 * with `session/load` otherwise, whose replay ends before its answer on
 * the four harnesses (Kimi 2.10.0 acp-server/src/server.ts loadSession,
 * OpenCode 1.19.5 ACP.loadSession, OpenHands CLI 1.16.0
 * acp_impl/agent/base_agent.py load_session). Updates that arrive before
 * the prompt is sent are never taken for the turn's.
 */
import { GeminiAcpTransport, MAX_GEMINI_ACP_LINE_BYTES, type GeminiAcpHost, type GeminiAcpPermission } from "./gemini-acp.js";

type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

/** The shared transport with the harness's own name in its errors and one generic request. */
export class NamedAcpTransport extends GeminiAcpTransport {
  private serial = 0;
  private readonly calls = new Map<string, { method: string; resolve(result: JsonObject): void; reject(error: Error): void }>();
  private ended: Error | null = null;

  constructor(private readonly label: string, private readonly named: GeminiAcpHost) {
    super({ ...named, onFailure: (error) => {
      const mapped = new Error(error.message.replaceAll("Gemini ACP", `${label} ACP`));
      this.ended = mapped;
      for (const call of this.calls.values()) call.reject(mapped);
      this.calls.clear();
      named.onFailure?.(mapped);
    } });
  }

  /** One request beside the transport's own, answered under a string id. */
  call(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.ended !== null) return Promise.reject(this.ended);
    const id = `codemux-${++this.serial}`;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { method, resolve, reject });
      const wire = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      if (Buffer.byteLength(wire) > MAX_GEMINI_ACP_LINE_BYTES || !this.named.write(wire)) {
        this.close(new Error(`Gemini ACP ${method} could not be written`));
      }
    });
  }

  override handleLine(line: string): void {
    if (this.ended !== null) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { super.handleLine(line); return; }
    const call = record(value) && typeof value.id === "string" && value.method === undefined ? this.calls.get(value.id) : undefined;
    if (call === undefined || !record(value)) { super.handleLine(line); return; }
    this.calls.delete(value.id as string);
    if (record(value.error)) {
      call.reject(new Error(`${this.label} ACP ${call.method} failed: ${String(value.error.message ?? "unknown error")}`));
    } else call.resolve(record(value.result) ? value.result : {});
  }
}

export interface AcpAskTurnHost {
  /** The harness's name in error texts. */
  label: string;
  /** Writes one line to the harness; false when its input has closed. */
  write(line: string): boolean;
  cwd: string;
  /** The native session id to reopen, or undefined for a new session. */
  resumeId: string | undefined;
  idPattern: RegExp;
  /** Whether the turn this object was made for is still the open one. */
  current(): boolean;
  /** The session's native id, known before the prompt is sent. */
  onSession(id: string): void;
  /** The auth method to send as `authenticate` after `initialize`, where the server opens no session without it (Cursor). */
  authenticate?: string;
  /** MCP servers the session gets when it is opened or reopened (stdio entries: name, command, args, env). */
  mcpServers?: JsonObject[];
  /** Settings the harness takes per ACP session (mode, model). */
  configure?(call: (method: string, params: JsonObject) => Promise<JsonObject>, sessionId: string): Promise<void>;
  /** One update of the prompt that is running. */
  onUpdate(update: JsonObject, raw: string): void;
  ask(request: GeminiAcpPermission): Promise<"allow" | "deny"> | "allow" | "deny";
  onFailure(error: Error): void;
}

/** The stop reasons that end a turn normally. */
export const ACP_END_REASONS: readonly string[] = ["end_turn", "max_tokens", "max_turn_requests"];

export class AcpAskTurn {
  private readonly transport: NamedAcpTransport;
  private prompted = false;
  private over = false;

  constructor(private readonly host: AcpAskTurnHost) {
    this.transport = new NamedAcpTransport(host.label, {
      write: host.write,
      onUpdate: (update, raw) => { if (this.prompted && !this.over && host.current()) host.onUpdate(update, raw); },
      onFailure: (error) => { if (!this.over && host.current()) host.onFailure(error); },
      onPermission: (request) => (this.over || !host.current() ? "deny" : host.ask(request)),
    });
  }

  get promptStarted(): boolean { return this.prompted; }

  /** Runs the turn. Resolves with the prompt's result, or null when the
   * turn stopped being the open one on the way. Rejects with the
   * harness's error. */
  async run(text: string): Promise<JsonObject | null> {
    try { return await this.dialogue(text); }
    catch (error) {
      // The transport words its errors for the harness it was written for.
      throw new Error((error instanceof Error ? error.message : String(error)).replaceAll("Gemini ACP", `${this.host.label} ACP`));
    }
  }

  private async dialogue(text: string): Promise<JsonObject | null> {
    const host = this.host;
    const initialized = await this.transport.initialize();
    if (!host.current()) return null;
    if (host.authenticate !== undefined) {
      await this.transport.authenticate(host.authenticate);
      if (!host.current()) return null;
    }
    const offered = record(initialized.agentCapabilities) && record(initialized.agentCapabilities.sessionCapabilities)
      && initialized.agentCapabilities.sessionCapabilities.resume !== undefined && initialized.agentCapabilities.sessionCapabilities.resume !== null;
    const id = await this.transport.open({ cwd: host.cwd, resumeId: host.resumeId, resumeMethod: offered ? "session/resume" : "session/load",
      ...(host.mcpServers === undefined ? {} : { mcpServers: host.mcpServers }) });
    if (!host.current()) return null;
    if (!host.idPattern.test(id)) throw new Error(`${host.label} ACP returned an invalid native session identity`);
    host.onSession(id);
    if (!host.current()) return null;
    if (host.configure !== undefined) {
      await host.configure((method, params) => this.transport.call(method, { sessionId: id, ...params }), id);
      if (!host.current()) return null;
    }
    this.prompted = true;
    const result = await this.transport.prompt(text);
    return host.current() ? result : null;
  }

  /** One stdout line of the server. A line that is no JSON object is not
   * a frame (a banner or a log line a harness prints beside the protocol)
   * and is skipped. */
  handleLine(line: string): void { if (!this.over && line.trimStart().startsWith("{")) this.transport.handleLine(line); }

  /** Asks the harness to stop the running prompt. */
  cancel(): void { if (this.prompted && !this.over) this.transport.cancel(); }

  /** The turn's process is gone or the turn is over: nothing more is read or answered. */
  close(): void {
    if (this.over) return;
    this.over = true;
    this.transport.close();
  }
}

/** Whether a serialized prompt fits one ACP frame. */
export function acpPromptDeliverable(text: string, sessionId: string): boolean {
  const wire = `${JSON.stringify({ jsonrpc: "2.0", id: Number.MAX_SAFE_INTEGER, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } })}\n`;
  return Buffer.byteLength(wire) <= MAX_GEMINI_ACP_LINE_BYTES;
}

/** The text of an `agent_message_chunk` update, or null for every other update. */
export function acpChunkText(update: JsonObject): string | null {
  const content = update.content as { type?: unknown; text?: unknown } | undefined;
  return update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string" ? content.text : null;
}
