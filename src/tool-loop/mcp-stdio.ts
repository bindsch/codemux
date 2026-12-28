/**
 * A minimal MCP client over stdio, for a tool server codemux starts
 * itself on behalf of a harness without an MCP client (chat-loop.ts).
 * Newline-delimited JSON-RPC 2.0: initialize, tools/list, tools/call.
 * Requests the server sends are answered with "method not found";
 * notifications are ignored.
 */
import { spawnGuarded } from "../guarded-spawn.js";
import { McpLineEncodingError, McpLineFrames, McpLineTooLongError } from "../mcp-line-frames.js";
import { createTerminationTarget, type TerminationTarget } from "../process-tree.js";
import { signalProcess } from "../process-runner.js";

type Json = Record<string, any>;

const PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOL_PAGES = 100;
/** How long close() waits for the server's exit, and how long the reader
 * waits for the exit status after the server's output ended. */
const EXIT_WAIT_MS = 3000;
const OUTPUT_END_WAIT_MS = 1000;
/** How long a request waits for its reply. A server that stops reading
 * its input, or that never answers, would otherwise leave the request
 * pending without end. The handshake and the inventory are quick; a tool
 * call may drive a browser for minutes. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60_000;
export const DEFAULT_CALL_TIMEOUT_MS = 10 * 60_000;

export interface McpStdioClientOptions {
  /** The wait for the reply to initialize and to tools/list, in milliseconds. */
  handshakeTimeoutMs?: number;
  /** The wait for the reply to tools/call, in milliseconds. */
  callTimeoutMs?: number;
}

/** Writes one line to the server's input and flushes it. Every outcome
 * of the write and of the flush is read: a thrown error, a rejected
 * promise, and the value a closed sink returns in place of a byte count
 * (a negative number, or no number at all). Each of them is reported to
 * `failed`, once or more; a thrown error is also rethrown. */
export function writeLine(sink: Pick<Bun.FileSink, "write" | "flush">, line: string, failed: (error: Error) => void): void {
  const report = (error: unknown): void => failed(error instanceof Error ? error : new Error(String(error)));
  const written = (count: unknown, call = "write"): void => {
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) report(`the ${call} returned ${String(count)}`);
  };
  const watch = (outcome: unknown, check: (value: unknown) => void): void => {
    if (outcome instanceof Promise) outcome.then(check, report);
    else check(outcome);
  };
  try {
    watch(sink.write(line), (count) => written(count));
    watch(sink.flush(), (count) => written(count, "flush"));
  } catch (error) { report(error); throw error; }
}

/** Resolves when `exited` does or after `ms`, and leaves no timer behind. */
async function exitedWithin(exited: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

/** Why a reply to a request is not a JSON-RPC 2.0 response; null when it
 * is one. A response names the version and holds exactly one of `result`
 * and `error`. MCP results are objects, and an error is an object. A reply
 * without either would otherwise read as an empty successful result. */
export function malformedReply(message: Json): string | null {
  if (message.jsonrpc !== "2.0") return "it does not name JSON-RPC 2.0";
  const hasResult = message.result !== undefined, hasError = message.error !== undefined;
  if (hasResult && hasError) return "it holds both a result and an error";
  if (!hasResult && !hasError) return "it holds neither a result nor an error";
  const member = hasResult ? message.result : message.error;
  if (typeof member !== "object" || member === null || Array.isArray(member)) return `its ${hasResult ? "result" : "error"} is not an object`;
  return null;
}

/** Why a tools/call result is not one; null when it is. The protocol
 * requires `content`, a list of content blocks, each an object with a
 * type. A result without the list would otherwise read as a call that
 * succeeded and printed nothing. */
export function malformedToolResult(result: Json): string | null {
  if (!Array.isArray(result.content)) return "it holds no `content` list";
  for (const block of result.content as unknown[]) {
    if (typeof block !== "object" || block === null || Array.isArray(block)) return "a content block is not an object";
    if (typeof (block as Json).type !== "string") return "a content block has no type";
  }
  if (result.isError !== undefined && typeof result.isError !== "boolean") return "its `isError` is not a boolean";
  return null;
}

export interface McpTool { name: string; description?: string; inputSchema?: Json }

/** Why a tools/list result is not an inventory page; null when it is one.
 * A page holds `tools`, a list of objects that each have a name, and an
 * optional string cursor. A page without the list would otherwise read
 * as a server that has no tools. */
export function malformedToolPage(result: Json): string | null {
  if (!Array.isArray(result.tools)) return "it holds no `tools` list";
  for (const tool of result.tools as unknown[]) {
    if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return "a tool is not an object";
    const { name, description, inputSchema } = tool as Json;
    if (typeof name !== "string" || name === "") return "a tool has no name";
    if (description !== undefined && typeof description !== "string") return `the description of the tool ${JSON.stringify(name)} is not a string`;
    if (inputSchema !== undefined && (typeof inputSchema !== "object" || inputSchema === null || Array.isArray(inputSchema))) {
      return `the input schema of the tool ${JSON.stringify(name)} is not an object`;
    }
  }
  if (result.nextCursor !== undefined && result.nextCursor !== null && typeof result.nextCursor !== "string") return "its `nextCursor` is not a string";
  return null;
}

export class McpStdioClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private target: TerminationTarget | null = null;
  private readonly readers: { cancel(): Promise<void> }[] = [];
  private nextId = 0;
  private closed = false;
  /** Why the server can answer nothing more: it exited, or its pipes failed. */
  private dead: Error | null = null;
  /** The server's exit, once seen: the cause named when its output ends. */
  private exit: Error | null = null;
  private stderrTail = "";
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
  private readonly onExit = (): void => this.closeSync();

  constructor(private readonly argv: string[], private readonly env: Record<string, string | undefined>, private readonly cwd: string,
    private readonly options: McpStdioClientOptions = {}) {}

  /** Spawns the server and completes the MCP handshake. */
  async start(): Promise<void> {
    const proc = this.proc = spawnGuarded(this.argv, { cwd: this.cwd, env: this.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
    this.target = createTerminationTarget(proc, true);
    process.once("exit", this.onExit);
    const output = this.read(proc.stdout as ReadableStream<Uint8Array>);
    void this.drain(proc.stderr as ReadableStream<Uint8Array>);
    // The exit can be seen before the output is read to its end, so a reply
    // the server wrote just before it exited is delivered first. A process
    // the server left holding the pipe is waited for OUTPUT_END_WAIT_MS only.
    void proc.exited.then(async (code) => {
      this.exit = new Error(`the tool server exited (${code})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-400)}` : ""}`);
      await exitedWithin(output, OUTPUT_END_WAIT_MS);
      this.fatal(this.exit);
    });
    await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "codemux-tool-loop", version: "1" } });
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /** The server's whole inventory. A malformed page is an error, never an empty page. */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await this.request("tools/list", cursor === undefined ? undefined : { cursor });
      const malformed = malformedToolPage(result);
      if (malformed !== null) throw new Error(`the tool server sent a malformed tools/list result: ${malformed}`);
      for (const tool of result.tools as McpTool[]) tools.push(tool);
      if (typeof result.nextCursor !== "string") return tools;
      // A cursor the server already gave would repeat the same pages.
      if (seen.has(result.nextCursor)) throw new Error("the tool server repeated a tools/list cursor");
      seen.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    // A partial list is never returned as the whole one.
    throw new Error(`the tool server's tools/list did not end within ${MAX_TOOL_PAGES} pages`);
  }

  /** Runs one tool call. When `signal` aborts, the server is sent the
   * protocol's cancellation notice for the request and the call rejects. */
  async callTool(name: string, input: Json, signal?: AbortSignal): Promise<Json> {
    const result = await this.request("tools/call", { name, arguments: input }, signal);
    const malformed = malformedToolResult(result);
    if (malformed !== null) throw new Error(`the tool server sent a malformed tools/call result: ${malformed}`);
    return result;
  }

  private write(message: Json): void {
    if (this.proc === null || this.closed) throw new Error("the tool server is closed");
    // A request written to a server that is gone would wait for an answer that cannot come.
    if (this.dead !== null) throw this.dead;
    // A failed write or flush means the server takes no more input: the
    // pending requests and every later one are rejected instead of
    // waiting for a reply that cannot come (writeLine reads every outcome).
    const failed = (error: Error): void => this.fatal(new Error(`the tool server's input failed: ${error.message}`));
    try { writeLine(this.proc.stdin as Bun.FileSink, `${JSON.stringify(message)}\n`, failed); }
    catch { /* reported to `failed` already */ }
    if (this.dead !== null) throw this.dead;
  }

  private request(method: string, params?: Json, signal?: AbortSignal): Promise<Json> {
    const id = ++this.nextId;
    return new Promise<Json>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("the tool call was cancelled")); return; }
      const cancel = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        try { this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "the harness closed its request" } }); }
        catch { /* the server is closed already */ }
        reject(new Error("the tool call was cancelled"));
      };
      const limit = method === "tools/call" ? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS : this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
      // No request stays pending without end: a server that stopped
      // reading or never answers is reported after the wait.
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener("abort", cancel);
        try { this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "no reply in time" } }); }
        catch { /* the server takes no input */ }
        reject(new Error(`the tool server did not answer ${method} within ${limit} ms`));
      }, limit);
      const settle = <T>(end: (value: T) => void) => (value: T): void => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); end(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      signal?.addEventListener("abort", cancel, { once: true });
      try { this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }); }
      catch (error) { this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener("abort", cancel); reject(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  /** Rejects the pending requests and every later one with the first such error. */
  private fatal(error: Error): void {
    this.dead ??= error;
    this.failAll(this.dead);
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private async drain(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    try { for await (const chunk of this.chunks(stream)) this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-2000); }
    catch { /* the server closed its stderr */ }
  }

  private async read(stream: ReadableStream<Uint8Array>): Promise<void> {
    // The framing and its 32 MiB message limit: mcp-line-frames.ts.
    const frames = new McpLineFrames();
    const split = (chunk: Uint8Array): string[] => {
      try { return frames.push(chunk); }
      catch (error) {
        if (error instanceof McpLineEncodingError) throw new Error(`the tool server sent ${error.message}`);
        throw error instanceof McpLineTooLongError ? new Error("the tool server sent a message above 32 MiB") : error;
      }
    };
    const take = (line: string): void => {
      let message: Json;
      // The protocol allows nothing else on stdout: a request whose
      // answer was lost this way would wait without end.
      try { message = JSON.parse(line) as Json; } catch { throw new Error("the tool server printed a line that is not JSON"); }
      if (typeof message !== "object" || message === null || Array.isArray(message)) throw new Error("the tool server printed a line that is not a JSON-RPC message");
      if (message.method !== undefined) {
        if (message.id !== undefined) this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      const entry = this.pending.get(message.id);
      if (entry === undefined) return;
      this.pending.delete(message.id);
      const malformed = malformedReply(message);
      if (malformed !== null) entry.reject(new Error(`the tool server sent a malformed reply: ${malformed}`));
      else if (message.error !== undefined) entry.reject(new Error(`tool server error: ${String(message.error.message ?? "unknown")}`));
      else entry.resolve(message.result as Json);
    };
    try {
      for await (const chunk of this.chunks(stream)) for (const line of split(chunk)) take(line);
      // A last message without a newline is read like the others (review 29).
      let last: string | null;
      try { last = frames.end(); } catch { throw new Error("the tool server sent a message that is not valid UTF-8"); }
      if (last !== null) take(last);
    } catch (error) { this.fatal(error instanceof Error ? error : new Error(String(error))); return; }
    // The output ended, so no answer can come. An exit names the cause
    // better (the handler in start() records it first); a server that
    // stays alive is reported after a short wait.
    if (this.proc !== null) await exitedWithin(this.proc.exited, OUTPUT_END_WAIT_MS);
    this.fatal(this.exit ?? new Error("the tool server closed its output"));
  }

  /** The chunks of an output stream, until its end or closeSync. */
  private async *chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader();
    this.readers.push(reader);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  }

  /** Stops the server and every process it started. A server the SIGKILL
   * does not end, or a process that left its group and holds a pipe, does
   * not keep codemux from exiting. */
  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    process.off("exit", this.onExit);
    if (this.target !== null) signalProcess(this.target, "SIGKILL", "tree");
    this.proc?.unref();
    for (const reader of this.readers) reader.cancel().catch(() => {});
    this.failAll(new Error("the tool server is closed"));
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.closeSync();
    if (proc !== null) await exitedWithin(proc.exited, EXIT_WAIT_MS);
  }
}
