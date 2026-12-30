import { createTerminationTarget, type TerminationTarget } from "./process-tree.js";
import { signalProcess } from "./process-runner.js";
import { FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS } from "./process-runner-exit.js";
import { sinkWriteState } from "./process-stdin-repeat.js";
import { spawnGuarded } from "./guarded-spawn.js";
import { precheckChildKeychainHomes } from "./darwin-keychain-home.js";
import type { ExperimentSpec } from "./experiment-mcp.js";
import { resolveTrustedExecutable, assertExecutablesUnchanged, executableCheck } from "./executable-security.js";
import { ExperimentFailure, ExperimentFailureCode, experimentFailure } from "./experiment-records.js";

export type JsonObject = Record<string, any>;
export type ExperimentRecord = (kind: string, fields: JsonObject) => void;
/** The bound on one experiment JSON-RPC message, measured on the JSON
 * body ALONE everywhere (review round 73): the HTTP relay's body reader
 * and its Content-Length gate count the body, and so does the forwarder
 * below — the newline the frame writers append for line framing is
 * transport, not message, and never counts. The relay measures the same
 * quantity on the FINAL form it forwards (its tools/call dispatch
 * injects a call id the client never sent) and refuses at HTTP, so a
 * body accepted on one side never dies in the other's hands. */
export const MAX_EXPERIMENT_MESSAGE_BYTES = 1024 * 1024;
const MAX_PENDING_REQUESTS = 256;

/** A single experiment-owned stdio process, outside the harness sandbox.
 * No shell, ambient environment, sampling, or elicitation is supplied.
 */
/** A notification resolves to nothing once its write settled. */
const settledNotification = (): undefined => undefined;

export class ExperimentServer {
  private proc?: ReturnType<typeof Bun.spawn>;
  private target?: TerminationTarget;
  private buffer = Buffer.alloc(0);
  private closed = false;
  private readers: Promise<void>[] = [];
  private exited?: Promise<void>;
  private closing?: Promise<void>;
  private drainDeadline = 0;
  private abandoned = false;
  private giveUp!: () => void;
  private readonly pipeGiveUp = new Promise<void>((resolve) => { this.giveUp = resolve; });
  private onExit = (): void => this.terminate();
  private pending = new Map<string, { resolve: (reply: JsonObject) => void; reject: (error: Error) => void }>();

  constructor(private spec: ExperimentSpec, private cwd: string,
    private environment: NodeJS.ProcessEnv, private record: ExperimentRecord,
    private fail: (error: Error) => void, private inventoryChanged: () => void = () => {}) {}

  start(): void {
    const env: Record<string, string> = {};
    for (const name of this.spec.env) {
      const value = this.environment[name];
      if (value === undefined) throw new Error(`experiment MCP environment variable ${name} is unset`);
      env[name] = value;
    }
    const command = resolveTrustedExecutable(this.spec.command, "experiment MCP server", this.cwd);
    // This spawn's own resolution (review round 13, edges 2): the re-stat
    // compares this identity alone, never one another launch in this
    // process recorded for the same path.
    const commandCheck = executableCheck(command);
    // The keychain-home check runs before the executable re-check, so no file
    // work sits between that re-check and the spawn (the spawn repeats it at no cost).
    precheckChildKeychainHomes([command, ...this.spec.args], env, this.cwd);
    assertExecutablesUnchanged([command], "experiment MCP server", undefined,
      commandCheck === null ? undefined : [commandCheck]);
    const proc = spawnGuarded([command, ...this.spec.args], {
      cwd: this.cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true,
    });
    this.proc = proc;
    this.target = createTerminationTarget(proc, true);
    process.once("exit", this.onExit);
    this.readers = [this.read(proc.stdout as ReadableStream<Uint8Array>, "server_stdout"),
      this.read(proc.stderr as ReadableStream<Uint8Array>, "server_stderr")];
    this.record("server_spawn", { pid: proc.pid });
    this.exited = proc.exited.then((code) => {
      // Natural exits remain failures during cleanup; only our SIGKILL is expected.
      if (!this.closed || proc.signalCode !== "SIGKILL") {
        this.fail(new ExperimentFailure(ExperimentFailureCode.ServerError, `experiment MCP server exited unexpectedly (${code})`));
      }
    });
  }

  request(message: JsonObject): Promise<JsonObject | undefined> {
    if (!this.proc || this.closed) return Promise.reject(new ExperimentFailure(ExperimentFailureCode.ServerError, "experiment MCP server is closed"));
    // The bound counts the serialized body alone; the appended newline
    // is framing and does not count (MAX_EXPERIMENT_MESSAGE_BYTES).
    const body = JSON.stringify(message);
    const line = `${body}\n`;
    if (Buffer.byteLength(body) > MAX_EXPERIMENT_MESSAGE_BYTES) throw new Error("experiment MCP request exceeds 1 MiB");
    const id = message.id;
    let key: string | undefined;
    if (id !== undefined) {
      key = this.key(id);
      if (this.pending.has(key) || this.pending.size >= MAX_PENDING_REQUESTS) {
        throw new Error("experiment MCP duplicate id or too many outstanding requests");
      }
    }
    this.record("server_stdin", { bytes_base64: Buffer.from(line).toString("base64"), rpc_id: id ?? null });
    // The sink's write result says what became of the message: a number
    // flushed it at once, a promise is pending behind backpressure (its
    // rejection ends the server instead of going unhandled, review round
    // 59), and any other synchronous result is a closed sink -- Bun answers
    // a boolean, or its own Error, instead of throwing (round 211) -- so
    // the message never left. One classifier (sinkWriteState) decides.
    const written = (this.proc.stdin as Bun.FileSink).write(line);
    if (sinkWriteState(written) === "closed") {
      const failure = this.stdinWriteFailure(written, true);
      this.fail(failure);
      // The pending slot is registered only on the delivered path below, so
      // the caller's rejection is this one; no slot is left to release.
      return Promise.reject(failure);
    }
    const flushed: Promise<unknown> = written instanceof Promise ? written : Promise.resolve(written);
    flushed.catch((error) => {
      const failure = this.stdinWriteFailure(error, false);
      // An id-bearing request never reaches the server: its caller is
      // answered and its pending slot released (review round 60).
      if (key !== undefined) {
        const entry = this.pending.get(key);
        this.pending.delete(key);
        entry?.reject(failure);
      }
      this.fail(failure);
    });
    // No await occurs before registration, so a response cannot overtake it.
    return key === undefined ? flushed.then(settledNotification) :
      new Promise((resolve, reject) => this.pending.set(key!, { resolve, reject }));
  }

  /** The one failure shape every failed stdin write reports: the write's
   * own result described, and a closed sink named as such. */
  private stdinWriteFailure(cause: unknown, closed: boolean): ExperimentFailure {
    const described = cause instanceof Error ? cause.message : String(cause);
    return new ExperimentFailure(ExperimentFailureCode.ServerError,
      `experiment MCP server stdin write failed (${described}${closed ? "; the stdin sink was closed" : ""})`);
  }

  private key(id: unknown): string {
    if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) {
      throw new Error("experiment MCP id must be a string or safe integer");
    }
    return JSON.stringify(id);
  }

  private async read(stream: ReadableStream<Uint8Array>, kind: string): Promise<void> {
    const reader = stream.getReader();
    // One reaction per reader. Per-read races retain every consumed chunk.
    void this.pipeGiveUp.then(() => { void reader.cancel().catch(() => {}); });
    try {
      while (!this.abandoned) {
        const next = await reader.read();
        if (next.done || this.abandoned) break;
        const bytes = next.value;
        this.record(kind, { bytes_base64: Buffer.from(bytes).toString("base64") });
        if (kind !== "server_stdout") continue;
        this.buffer = Buffer.concat([this.buffer, bytes]);
        let newline: number;
        while ((newline = this.buffer.indexOf(10)) !== -1) {
          // The body alone counts; the framing newline never does (round 75).
          if (newline > MAX_EXPERIMENT_MESSAGE_BYTES) throw new Error("experiment MCP response exceeds 1 MiB");
          const line = this.buffer.subarray(0, newline);
          this.buffer = this.buffer.subarray(newline + 1);
          // A line that is blank after stripping CR is skipped (round 391,
          // item 3): a CRLF-framing server emits its blank line as a bare CR,
          // which the bridge's reader also skips. JSON.parse accepts the
          // trailing CR of a framed reply, so only the blank line needs this.
          if (line.length === 0 || (line.length === 1 && line[0] === 13)) continue;
          const message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
          if (!message || message.jsonrpc !== "2.0") throw new Error("invalid experiment MCP JSON-RPC response");
          if (message.method === "notifications/tools/list_changed" && !("id" in message)) {
            this.record("server_notification", { method: message.method });
            // Do not await the recheck: its replies use this same reader.
            this.inventoryChanged();
            continue;
          }
          // The experiment is a tool server, not an additional model client.
          if (message.method !== undefined) throw new Error("experiment MCP server-initiated requests and notifications are unsupported");
          const key = this.key(message.id);
          const pending = this.pending.get(key);
          if (!pending || ("result" in message) === ("error" in message)) throw new Error("unexpected experiment MCP response");
          this.pending.delete(key);
          pending.resolve(message);
        }
        if (this.buffer.length > MAX_EXPERIMENT_MESSAGE_BYTES) throw new Error("experiment MCP response exceeds 1 MiB");
      }
      if (kind === "server_stdout") {
        this.validatePartial();
        if (!this.closed) throw new ExperimentFailure(ExperimentFailureCode.ServerError, "experiment MCP stdout closed before run completion");
      }
    } catch (error) {
      if (this.abandoned) return;
      const failure = experimentFailure(error);
      // The reader is dead, so no reply will ever settle a pending request:
      // each caller is answered with the failure instead of waiting until
      // close (review round 75).
      this.rejectPending(failure);
      this.fail(failure);
    } finally {
      // Cancellation itself need not settle if a descendant retains the pipe.
      void reader.cancel().catch(() => {});
    }
  }

  private rejectPending(failure: ExperimentFailure): void {
    for (const pending of this.pending.values()) pending.reject(failure);
    this.pending.clear();
  }

  validatePartial(): void {
    if (this.buffer.length === 0) return;
    const bytes = this.buffer;
    this.buffer = Buffer.alloc(0);
    try { this.record("server_stdout_partial", { bytes_base64: bytes.toString("base64") }); }
    finally { this.fail(new Error("incomplete experiment MCP server stdout frame")); }
  }

  terminate(): void {
    if (this.closed) return;
    if (typeof this.proc?.exitCode === "number" || typeof this.proc?.signalCode === "string") {
      this.fail(new ExperimentFailure(ExperimentFailureCode.ServerError, "experiment MCP server exited before termination"));
    }
    this.closed = true;
    this.drainDeadline = performance.now() + FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS;
    // Kill the tree even after the leader exits: background commands belong
    // to this run. The runner's documented orphan-before-snapshot limit applies.
    if (this.target) signalProcess(this.target, "SIGKILL", "tree");
  }

  close(): Promise<void> {
    return this.closing ??= this.drain();
  }

  private async drain(): Promise<void> {
    this.terminate();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = Promise.allSettled(this.readers);
    // Readers can finish before the queued exit callback records a failure.
    const finished = Promise.allSettled([drained, this.exited]);
    try {
      const complete = await Promise.race([
        finished.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, this.drainDeadline - performance.now()));
        }),
      ]);
      if (!complete) {
        this.abandoned = true;
        this.giveUp();
        // A server SIGKILL did not end must not keep codemux from exiting.
        this.proc?.unref?.();
        await drained;
        this.fail(new ExperimentFailure(ExperimentFailureCode.ServerError, "experiment MCP server did not finish termination and output draining; readers abandoned"));
      }
    } finally { if (timer) clearTimeout(timer); }
    process.off("exit", this.onExit);
    this.validatePartial();
    this.rejectPending(new ExperimentFailure(ExperimentFailureCode.ServerError, "experiment MCP run ended"));
  }
}
