import { MAX_CAPTURE_BYTES, type StdoutSink } from "./process-runner.js";
import type { RunContext } from "./run-context.js";
import type { RunRequest } from "./types.js";
import { allowNoKimiTools, applyKimiPrintDefaults, kimiPrintPolicy, type KimiPrintPolicy } from "./kimi-acp-home.js";
import { settleKimiAcpSession, type KimiAcpSettleStop } from "./kimi-acp-settle.js";
import {
  KIMI_ACP_MODE, kimiAcpErrorText, kimiAcpInitialize, kimiAcpPermissionReply, kimiAcpPromptBlocks, kimiAcpRequest,
  type KimiAcpMessage,
} from "./kimi-acp-protocol.js";
import { createKimiPolicyHome, type KimiStrictPlan } from "./kimi-run-policy.js";

export { kimiAcpCarries } from "./kimi-acp-protocol.js";

/** How long `kimi acp` may take from launch to accepting the prompt
 * (initialize, session/new, mode and model). A process that never speaks
 * ACP would otherwise hold the run until the run's own timeout. */
export const KIMI_ACP_SETUP_MS = 60_000;
/** How long `kimi acp` may take to exit once its stdin is closed after a
 * completed run, before the runner stops it and keeps the result. */
export const KIMI_ACP_EXIT_GRACE_MS = 5_000;

/** The bytes of one printed message line around its content: `{"role":"assistant","content":""}` and the newline. */
const MESSAGE_LINE_BYTES = Buffer.byteLength(JSON.stringify({ role: "assistant", content: "" })) + 1;

function warnOnStderr(message: string): void { process.stderr.write(`codemux: ${message}\n`); }

type Step = "initialize" | "session/new" | "session/set_mode" | "session/set_model" | "session/prompt" | "settling" | "done";

/** Where the session's wire logs are and print mode's rule for what follows the first turn. */
export interface KimiAcpSettling {
  kimiHome: string; policy: KimiPrintPolicy; pollMs?: number; steerGraceMs?: number;
  /** Where a settle warning goes; the default writes it on stderr. */
  warn?: (message: string) => void;
}

/**
 * One `codemux run -a kimi` over `kimi acp`, which keeps the prompt out
 * of argv. The sink writes the JSON-RPC requests on the child's stdin,
 * reads its stdout, and hands the result parse the same stream-json lines
 * print mode prints: one `{role:"assistant",content}` line per assistant
 * message and the `session.resume_hint` line that names the session, so
 * the reply, the session id and the wire-log usage are read by the one
 * existing Kimi parse. A failure becomes the wire's `{type:"error"}` line.
 * After the turn the sink keeps stdin open for as long as print mode
 * would have stayed alive (kimi-acp-settle.ts), then closes it.
 */
export class KimiAcpRun implements StdoutSink {
  private write: (line: string) => void = () => {};
  private end: () => void = () => {};
  private step: Step = "initialize";
  private nextId = 1;
  private pendingId = 0;
  private buffer = "";
  private bytes = 0;
  private sessionId: string | null = null;
  private readonly messages: string[] = [];
  private current = "";
  private failure: string | null = null;
  private cwd = process.cwd();
  private setupTimer?: ReturnType<typeof setTimeout>;
  private stopSettling: KimiAcpSettleStop = () => [];

  /** `model` is the id to select, or undefined when the environment's
   * provider override or the operator's default decides. */
  constructor(private readonly prompt: string, private readonly model?: string,
    private readonly setupMs = KIMI_ACP_SETUP_MS, private readonly settling?: KimiAcpSettling) {}

  start(write: (line: string) => void, end: () => void, _abort: () => void, cwd?: string): void {
    this.write = write; this.end = end; this.cwd = cwd ?? this.cwd;
    this.pendingId = this.nextId++;
    this.setupTimer = setTimeout(() => this.fail(`kimi acp did not finish ${this.step} within ${this.setupMs} ms`), this.setupMs);
    this.setupTimer.unref?.();
    write(kimiAcpInitialize(this.pendingId));
  }

  private send(step: Step, method: string, params: KimiAcpMessage): void {
    this.step = step; this.pendingId = this.nextId++;
    this.write(kimiAcpRequest(this.pendingId, method, params));
  }

  private fail(message: string): void {
    clearTimeout(this.setupTimer);
    this.stopSettling();
    if (this.step === "done") return;
    this.failure ??= message;
    // A turn in flight is canceled before stdin closes, so the server
    // settles it and exits instead of running tools for a dead client.
    if (this.step === "session/prompt" && this.sessionId !== null) {
      this.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }) + "\n");
    }
    this.step = "done"; this.end();
  }

  push(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > MAX_CAPTURE_BYTES) { this.buffer = ""; this.fail("kimi acp printed a line past the capture limit"); return; }
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === "" || this.step === "done") continue;
      let message: KimiAcpMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        message = parsed as KimiAcpMessage;
      } catch { this.fail("kimi acp printed a line that is not a JSON-RPC message"); return; }
      this.receive(message);
    }
  }

  private receive(message: KimiAcpMessage): void {
    if (typeof message.method === "string") {
      if (message.id === undefined) { this.update(message); return; }
      // The one reverse request the carrier answers; it advertised no
      // file, terminal or elicitation capability, so anything else is refused.
      this.write(message.method === "session/request_permission"
        ? kimiAcpPermissionReply(message.id, message.params)
        : JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not supported by codemux" } }) + "\n");
      return;
    }
    if (message.id !== this.pendingId) return;
    if (message.error !== undefined) { this.fail(kimiAcpErrorText(message.error)); return; }
    this.advance((message.result ?? {}) as KimiAcpMessage);
  }

  private advance(result: KimiAcpMessage): void {
    switch (this.step) {
      case "initialize":
        this.send("session/new", "session/new", { cwd: this.cwd, mcpServers: [] }); return;
      case "session/new":
        if (typeof result.sessionId !== "string" || result.sessionId === "") { this.fail("kimi acp session/new returned no session id"); return; }
        this.sessionId = result.sessionId;
        this.send("session/set_mode", "session/set_mode", { sessionId: this.sessionId, modeId: KIMI_ACP_MODE }); return;
      case "session/set_mode":
        if (this.model !== undefined) { this.send("session/set_model", "session/set_model", { sessionId: this.sessionId, modelId: this.model }); return; }
        this.sendPrompt(); return;
      case "session/set_model":
        this.sendPrompt(); return;
      case "session/prompt":
        this.flush();
        // A canceled or refused turn is no answer; `end_turn` is the only
        // completed stop reason this dialect reports.
        if (result.stopReason !== "end_turn") { this.fail(`kimi acp turn ended with stop reason ${JSON.stringify(result.stopReason)}`); return; }
        this.settle(); return;
      case "settling": case "done": return;
    }
  }

  /** Hold stdin open while print mode would still be running, then add
   * the text of the turns background tasks steered: the ACP server sends
   * no update for a turn no prompt drives. */
  private settle(): void {
    if (this.settling === undefined || this.sessionId === null) { this.step = "done"; this.end(); return; }
    this.step = "settling";
    this.stopSettling = settleKimiAcpSession(this.settling.kimiHome, this.sessionId, this.settling.policy, (result) => {
      if (this.step !== "settling") return;
      this.messages.push(...result.texts.filter((text) => text !== ""));
      if (result.failure !== undefined) { this.fail(result.failure); return; }
      // The wait was cut short (ceiling, turn limit, stall): the run still
      // succeeds with what it has, and says so.
      if (result.warning !== undefined) (this.settling?.warn ?? warnOnStderr)(result.warning);
      this.step = "done"; this.end();
    }, this.settling.pollMs, undefined, this.settling.steerGraceMs);
  }

  private sendPrompt(): void {
    clearTimeout(this.setupTimer);
    this.send("session/prompt", "session/prompt", { sessionId: this.sessionId, prompt: kimiAcpPromptBlocks(this.prompt) });
  }

  /** Only a completed run may be stopped as complete. */
  get completeAfterEndMs(): number | undefined { return this.failure === null && this.step === "done" ? KIMI_ACP_EXIT_GRACE_MS : undefined; }
  /** A failed run's server gets the same grace to exit on its closed stdin, then is stopped and the run stays failed. */
  get failedAfterEndMs(): number | undefined { return this.failure !== null ? KIMI_ACP_EXIT_GRACE_MS : undefined; }

  /** Message text arrives as `agent_message_chunk` deltas; a tool call
   * ends the message before it, as print mode's one line per message does. */
  private update(message: KimiAcpMessage): void {
    if (message.method !== "session/update") return;
    // After the prompt's response the wire log is the one source of later
    // turns' text (settle): Kimi 2.10.0 also sends chunks for a turn a cron
    // fire starts, and counting both printed that reply twice (live, 2026-12-13).
    if (this.step !== "session/prompt") return;
    const update = (message.params as { update?: KimiAcpMessage } | null)?.update;
    if (update?.sessionUpdate === "tool_call") { this.flush(); return; }
    if (update?.sessionUpdate !== "agent_message_chunk") return;
    const content = update.content as { type?: unknown; text?: unknown } | null;
    if (content?.type !== "text" || typeof content.text !== "string") return;
    // Counted as finish() prints it: a JSON string, in which a quote, a
    // backslash or a control character takes more bytes than in the text.
    if (this.current === "") this.bytes += MESSAGE_LINE_BYTES;
    this.bytes += Buffer.byteLength(JSON.stringify(content.text)) - 2;
    if (this.bytes > MAX_CAPTURE_BYTES) { this.fail("kimi acp reply passed the capture limit"); return; }
    this.current += content.text;
  }

  private flush(): void {
    if (this.current !== "") this.messages.push(this.current);
    this.current = "";
  }

  /** The size of what finish() prints, which is what the runner bounds
   * (process-capture.ts). While chunks arrive it is their serialized
   * size; finish() replaces it with the exact size of its output. A count
   * past the limit stays past it. */
  keptBytes(): number { return this.bytes; }

  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    clearTimeout(this.setupTimer);
    // A run that ends while the session is still held open (its timeout, a
    // signal) keeps the text of the later turns that already completed.
    this.messages.push(...this.stopSettling({ readTexts: this.step === "settling" }).filter((text) => text !== ""));
    this.flush();
    const lines: unknown[] = this.messages.map((content) => ({ role: "assistant", content }));
    const completed = this.step === "done" && this.failure === null;
    // The server closed its stdout before the turn completed: nothing can
    // answer now. Stdin is closed, and the runner stops a server that
    // stays alive after the grace, not at the run's timeout. No cancel is
    // written: the server may have exited, and its pipe would refuse it.
    if (!completed && this.failure === null && !options?.timedOut && !options?.aborted) {
      this.failure = `kimi acp ended during ${this.step} before the turn completed`;
      this.step = "done"; this.end();
    }
    // A recorded failure is always printed: a run stopped later keeps its cause.
    if (this.failure !== null) lines.push({ type: "error", message: this.failure });
    if (completed && this.sessionId !== null) {
      lines.push({ role: "meta", type: "session.resume_hint", session_id: this.sessionId,
        command: `kimi -r ${this.sessionId}`, content: `To resume this session: kimi -r ${this.sessionId}` });
    }
    const output = lines.map((line) => JSON.stringify(line) + "\n").join("");
    this.bytes = Math.max(this.bytes, Buffer.byteLength(output));
    return output;
  }
}

/**
 * The run context of a carried prompt. `kimi acp` takes none of print
 * mode's per-run flags, so every policy rides a private Kimi home named
 * by KIMI_CODE_HOME (and HOME under --hermetic), which the ACP server
 * reads like any other Kimi process (kimi-code acp.ts: homeDir
 * getDataDir()). Every carried run has one, because print mode's config
 * defaults are written into its config.toml (kimi-acp-home.ts):
 * - --hermetic: the filtered private home. Its user skill and agent
 *   roots are empty and the project ones are refused or hidden before
 *   launch (kimi-project-safety.ts, hermetic-shadow.ts), which is what
 *   print mode's --skills-dir and --agent-file add on top.
 * - --tools none: the global tool allowlist in the home's config.toml
 *   (kimi-acp-home.ts), in place of the agent file's `tools: []`.
 * - --no-web and Playwright MCP: the same config.toml and mcp.json
 *   edits as print mode (kimi-run-policy.ts).
 * - a strict sandbox: the same private home and grants.
 * `model` is the adapter's choice for `session/set_model`.
 */
export function prepareKimiAcpRun(request: RunRequest, brandHome: string, strict: KimiStrictPlan | undefined,
  printOnly: boolean, model: string | undefined, environment: NodeJS.ProcessEnv): RunContext {
  const home = createKimiPolicyHome(brandHome, request, printOnly, strict);
  // A print-only preview has no home on disk: nothing is written or read.
  if (printOnly) return { kimiHermeticHome: home, stdoutSink: new KimiAcpRun(request.prompt, model) };
  try {
    if (request.tools === "none") allowNoKimiTools(home.kimiHome);
    applyKimiPrintDefaults(home.kimiHome);
    const settling = { kimiHome: home.kimiHome, policy: kimiPrintPolicy(home.kimiHome, environment) };
    return { kimiHermeticHome: home, stdoutSink: new KimiAcpRun(request.prompt, model, KIMI_ACP_SETUP_MS, settling) };
  } catch (error) { home.finalize(); throw error; }
}
