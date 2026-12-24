/**
 * One Cursor experiment run (cursor-agent 2026.12.10, live 2026-12-13).
 *
 * The run's private HOME (src/cursor-hermetic.ts) is the carrier. Its
 * `.cursor/mcp.json` names the one experiment server as a remote server:
 * the loopback relay's URL and a bearer header. Its
 * `.cursor/cli-config.json` allows that server's tools and nothing else,
 * so a read-only headless run can call them without a prompt. The launch
 * adds `--approve-mcps`, which approves every server of the process; the
 * private home defines this one only, and inside scode the project's own
 * `.cursor` is hidden from the run.
 *
 * Cursor's MCP request carries no call id. The `tool_call` started event
 * on stdout names the call before the client asks the server, so a relay
 * request takes the id of the one unclaimed started event with the same
 * tool and arguments. Two identical calls open at once are refused.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { capturePrefix } from "./experiment-capture.js";
import { assertCursorExperimentResult, cursorExperimentEvent, cursorMcpCallEvent, verifyCursorExperimentEvidence, type CursorMcpCallEvent } from "./cursor-experiment-content.js";
import { cursorPrivateStateRoot } from "./cursor-hermetic.js";
import { experimentToolTimeoutSeconds, type ExperimentSpec } from "./experiment-mcp.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import { ExperimentHttpRelay, type ExperimentRelayCall } from "./experiment-relay.js";
import { MAX_CAPTURE_BYTES, type StdoutSink } from "./process-runner.js";
import type { RunRequest, RunResult } from "./types.js";

export type CursorExperimentRelay = Pick<ExperimentHttpRelay, "token" | "url" | "spec" | "recordingPath" | "calls" |
  "record" | "failureError" | "resolveCallId" | "validateResult" | "onFailure" | "start" | "finish" | "fail" |
  "terminateProtocol" | "close" | "closeSync">;

const MAX_NATIVE_CALLS = 10_000;
const MAX_PENDING_IDENTITIES = 64;

/** The private server file: one remote server, the relay. */
export function cursorExperimentMcpJson(name: string, url: string, token: string, timeoutSeconds: number): string {
  return JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${token}` }, timeout: timeoutSeconds * 1000 } } });
}

/** The private permission file: the experiment server's tools, and no other tool. */
export function cursorExperimentCliConfig(name: string): string {
  return JSON.stringify({ version: 1, permissions: { allow: [`Mcp(${name}:*)`], deny: [] } });
}

export class CursorExperimentRun implements StdoutSink {
  readonly relay: CursorExperimentRelay;
  private capture = "";
  private pendingLine = "";
  private bytes = 0;
  private preparing?: Promise<void>;
  private completing?: Promise<void>;
  private closing?: Promise<void>;
  private finished = false;
  private interrupted = false;
  private copied = false;
  private readonly started = new Map<string, CursorMcpCallEvent>();
  private readonly completedAt = new Map<string, number>();
  private readonly claimed = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private removeFailureListener?: () => void;

  constructor(spec: ExperimentSpec, cwd: string, private readonly home: string, environment: NodeJS.ProcessEnv,
    private readonly prompt: string, relay?: CursorExperimentRelay) {
    this.relay = relay ?? new ExperimentHttpRelay(spec, cwd, environment);
    this.relay.validateResult = assertCursorExperimentResult;
    this.relay.resolveCallId = (call) => this.resolveNativeCall(call);
  }

  get recordingPath(): string { return this.relay.recordingPath; }
  get capturedOutput(): string { return this.capture; }
  get hasOutput(): boolean { return this.bytes > 0; }

  prepare(): Promise<void> {
    return this.preparing ??= (async () => {
      try {
        await this.relay.start();
        const root = cursorPrivateStateRoot(this.home);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const name = this.relay.spec.name;
        writeFileSync(join(root, "mcp.json"), cursorExperimentMcpJson(name, this.relay.url, this.relay.token,
          experimentToolTimeoutSeconds(this.relay.spec)), { mode: 0o600, flag: "wx" });
        writeFileSync(join(root, "cli-config.json"), cursorExperimentCliConfig(name), { mode: 0o600, flag: "wx" });
      } catch (error) { this.relay.fail(error); throw error; }
    })();
  }

  start(write: (text: string) => void, end: () => void, abort: () => void): void {
    this.removeFailureListener = this.relay.onFailure(() => { this.wake(); abort(); });
    if (this.relay.failureError) { abort(); return; }
    write(this.prompt); end();
  }

  push(chunk: string): void {
    if (this.finished) return;
    this.capture += capturePrefix(chunk, Math.max(0, MAX_CAPTURE_BYTES - this.bytes));
    this.bytes += Buffer.byteLength(chunk);
    try {
      if (this.bytes > MAX_CAPTURE_BYTES) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor stdout exceeds the capture bound");
      this.pendingLine += chunk;
      let newline: number;
      while ((newline = this.pendingLine.indexOf("\n")) >= 0) {
        const line = this.pendingLine.slice(0, newline); this.pendingLine = this.pendingLine.slice(newline + 1);
        if (!line.trim()) continue;
        const native = cursorMcpCallEvent(cursorExperimentEvent(line));
        if (native === undefined) continue;
        if (native.phase === "completed") { this.completedAt.set(native.id, Date.now() / 1000); continue; }
        if (this.started.has(native.id) || this.started.size >= MAX_NATIVE_CALLS) {
          throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor native call identity is repeated or exceeds its bound");
        }
        this.started.set(native.id, native);
      }
      this.wake();
    } catch (error) { this.relay.fail(error); this.wake(); }
  }

  private async resolveNativeCall(call: ExperimentRelayCall): Promise<string> {
    for (;;) {
      if (this.relay.failureError) throw this.relay.failureError;
      const open = [...this.started.values()].filter((event) => !this.claimed.has(event.id) &&
        event.server === this.relay.spec.name && event.tool === call.name && isDeepStrictEqual(event.input, call.input ?? {}));
      // Two open calls with the same tool and arguments cannot be told apart.
      if (open.length > 1) throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor parallel calls with identical arguments are ambiguous");
      const id = open[0]?.id;
      if (id !== undefined) { this.claimed.add(id); return id; }
      if (this.finished || this.interrupted) throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor MCP request lacks a native stdout identity");
      if (this.waiters.size >= MAX_PENDING_IDENTITIES) throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor pending native identities exceed 64");
      await new Promise<void>((resolve) => { this.waiters.add(resolve); });
    }
  }

  private wake(): void { for (const resolve of this.waiters) resolve(); this.waiters.clear(); }
  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    this.interrupted ||= options?.timedOut === true || options?.aborted === true;
    this.finished = true; this.wake(); return this.capture;
  }
  keptBytes(): number { return this.bytes; }
  closeProtocol(): void { this.removeFailureListener?.(); this.removeFailureListener = undefined; this.finished = true; this.wake(); }
  terminateProtocol(): void { this.interrupted = true; this.wake(); this.relay.terminateProtocol(); }

  complete(options?: { timedOut: boolean }): Promise<void> {
    this.interrupted ||= options?.timedOut === true;
    return this.completing ??= (async () => {
      try {
        this.preserve();
        if (this.interrupted || this.bytes > MAX_CAPTURE_BYTES) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor experiment capture was interrupted or oversized");
        this.relay.finish();
        verifyCursorExperimentEvidence(this.relay, this.capture, this.completedAt);
      } catch (error) { this.relay.fail(error); }
      if (this.relay.failureError) throw this.relay.failureError;
    })();
  }

  close(): Promise<void> { this.closeProtocol(); this.preserve(); return this.closing ??= this.relay.close(); }
  closeSync(): void { this.closeProtocol(); this.preserve(); this.relay.closeSync(); }
  private preserve(): void {
    if (this.copied || !this.preparing) return;
    this.copied = true;
    try { this.relay.record("harness_stdout", { bytes_base64: Buffer.from(this.capture).toString("base64") }); }
    catch (error) { this.relay.fail(error); }
  }
}

/** Adds the recording path to a `--result-json` envelope; a plain result is unchanged. */
export function cursorExperimentResult(result: RunResult, request: RunRequest, recording: string): RunResult {
  if (!request.resultJson) return result;
  try {
    const envelope = JSON.parse(result.stdout);
    if (envelope === null || typeof envelope !== "object" || envelope.codemux === null || typeof envelope.codemux !== "object") return result;
    envelope.codemux.recording = recording;
    return { ...result, stdout: JSON.stringify(envelope) + "\n" };
  } catch { return result; }
}
