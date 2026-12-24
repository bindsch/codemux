import { statSync } from "node:fs";
import { ExperimentHttpRelay } from "./experiment-relay.js";
import { ExperimentKimiEvidence } from "./experiment-kimi.js";
import { discoverKimiWireLog } from "./experiment-kimi-wire.js";
import { copyExperimentHarnessLog } from "./experiment-harness-log.js";
import { writeKimiExperimentConfig } from "./experiment-kimi-config.js";
import { assertKimiResult } from "./experiment-kimi-content.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { ExperimentSpec } from "./experiment-mcp.js";
import { kimiWireUsage } from "./kimi-wire-log.js";
import { MAX_CAPTURE_BYTES, PIPE_GIVE_UP_MS, type StdoutSink } from "./process-runner.js";
import { capturePrefix } from "./experiment-capture.js";
import { KimiAcpEvidenceReader } from "./experiment-kimi-acp-reader.js";
import { allowOnlyKimiTools, kimiAcpTurnFailure } from "./kimi-acp-home.js";
import { kimiExperimentToolPattern } from "./experiment-kimi-config.js";
import type { KimiAcpRun } from "./kimi-acp-run.js";
import type { ResultUsageBlock } from "./types.js";
import { finalizeAll, finalizeAllAsync } from "./run-finalizers.js";

const WIRE_FLUSH_POLL_MS = 25;
const WIRE_FLUSH_QUIET_MS = 100;
const isNativeTimeout = (error?: ExperimentFailure): error is ExperimentFailure =>
  error?.code === Code.ServerError && /^kimi tool call timed out after \d+ ms$/.test(error.message);
const isServerExit = (error: ExperimentFailure): boolean => error.code === Code.ServerError &&
  /^experiment MCP (?:stdout closed before run completion|server exited before termination|server exited unexpectedly \(-?\d+\))$/.test(error.message);

/** One run's relay, raw headless stream, and private model-context evidence. */
export class ExperimentKimiRun implements StdoutSink {
  readonly relay: ExperimentHttpRelay;
  readonly evidence: ExperimentKimiEvidence;
  private buffer = "";
  private capture = "";
  private capturedBytes = 0;
  private closed = false;
  private started = false;
  private completePromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private removeFailureListener?: () => void;
  private usage?: ResultUsageBlock;
  private logCopied = false;
  private timedOut = false;
  private abort?: () => void;
  private harnessActive = false;
  private harnessExitedAt = 0;
  private pendingServerFailure?: ExperimentFailure;
  private laterFailure?: ExperimentFailure;
  private reconciliation?: Promise<void>;
  private serverFailureFinalized = false;

  private readonly acp?: KimiAcpEvidenceReader;

  /** `carrier` is the ACP prompt carrier of a run whose prompt stays out
   * of argv (experiment-kimi-acp.ts); without one the run is print mode. */
  constructor(spec: ExperimentSpec, cwd: string, private kimiHome: string,
    private agentFile: string, environment: NodeJS.ProcessEnv, private readonly carrier?: KimiAcpRun) {
    if (carrier) this.acp = new KimiAcpEvidenceReader();
    this.relay = new ExperimentHttpRelay(spec, cwd, environment);
    this.relay.validateResult = assertKimiResult;
    this.evidence = new ExperimentKimiEvidence(this.relay, { kimiHome,
      onFailure: (error) => this.relay.fail(error) });
    this.relay.mapFailure = (error) => {
      if (!isServerExit(error)) return error;
      this.evidence.refresh(false);
      const native = this.evidence.failureError;
      return isNativeTimeout(native) ? native : error;
    };
    this.relay.deferFailure = (error) => {
      if (this.serverFailureFinalized) return false;
      if (this.pendingServerFailure) {
        // A substantive failure that lands while the server exit is being
        // reconciled used to be discarded outright; the first one is kept
        // and finalized ahead of the generic exit (review round 100).
        if (!isServerExit(error)) this.laterFailure ??= error;
        return true;
      }
      if (isServerExit(error)) {
        this.pendingServerFailure = error;
        this.abort?.();
        return true;
      }
      return false;
    };
    this.relay.resolveCallId = (call) => this.evidence.resolveCallId(call);
  }

  get recordingPath(): string { return this.relay.recordingPath; }
  get hasOutput(): boolean { return this.capturedBytes > 0; }
  get capturedOutput(): string { return this.capture; }
  get completeAfterEndMs(): number | undefined { return this.carrier?.completeAfterEndMs; }
  get failedAfterEndMs(): number | undefined { return this.carrier?.failedAfterEndMs; }

  start(write: (text: string) => void, end: () => void, abort: () => void, cwd?: string): void {
    this.harnessActive = true;
    this.abort = abort;
    this.removeFailureListener = this.relay.onFailure(() => abort());
    // Print mode has its prompt in argv and reads nothing; the carrier writes the prompt on stdin.
    if (this.carrier) this.carrier.start(write, end, abort, cwd); else end();
    if (this.pendingServerFailure) abort();
  }

  closeProtocol(): Promise<void> {
    if (this.harnessActive) this.harnessExitedAt = Date.now();
    this.harnessActive = false;
    this.abort = undefined;
    this.removeFailureListener?.();
    this.removeFailureListener = undefined;
    return this.reconcileServerFailure();
  }

  async prepare(): Promise<void> {
    if (this.started) return;
    await this.relay.start();
    this.started = true;
    writeKimiExperimentConfig(this.relay, this.kimiHome, this.agentFile);
    // `kimi acp` takes no agent file: the same one-pattern tool list rides the private config.
    if (this.carrier) allowOnlyKimiTools(this.kimiHome, [kimiExperimentToolPattern(this.relay.spec.name)]);
  }

  push(chunk: string): void {
    if (this.closed || this.capturedBytes > MAX_CAPTURE_BYTES) return;
    this.carrier?.push(chunk);
    if (!this.carrier) this.capture += capturePrefix(chunk, MAX_CAPTURE_BYTES - this.capturedBytes);
    this.capturedBytes += Buffer.byteLength(chunk);
    if (this.capturedBytes > MAX_CAPTURE_BYTES) { this.buffer = ""; return; }
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline + 1);
      this.buffer = this.buffer.slice(newline + 1);
      this.takeLine(line);
    }
  }

  private takeLine(line: string): void {
    this.relay.record("harness_stdout", { bytes_base64: Buffer.from(line).toString("base64") });
    if (!line.trim()) return;
    // A carried run's stdout is JSON-RPC; its frames reach the evidence check in verify().
    // The carrier fails the run on a line that is no JSON-RPC message, so one is skipped here.
    if (this.acp) { try { this.acp.accept(JSON.parse(line)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; } return; }
    this.evidence.accept(JSON.parse(line));
  }

  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    this.timedOut ||= options?.timedOut === true;
    if (!this.closed) {
      this.closed = true;
      if (this.buffer !== "" && this.capturedBytes <= MAX_CAPTURE_BYTES) {
        if (options?.timedOut || options?.aborted) {
          this.relay.record("harness_stdout_partial", { bytes_base64: Buffer.from(this.buffer).toString("base64") });
        } else this.takeLine(this.buffer);
      }
      this.buffer = "";
      // The carrier prints what print mode would have: the assistant messages and the resume hint.
      if (this.carrier) this.capture = this.carrier.finish(options);
    }
    return this.capture;
  }

  keptBytes(): number { return this.carrier ? Math.max(this.carrier.keptBytes(), this.capturedBytes > MAX_CAPTURE_BYTES ? this.capturedBytes : 0) : this.capturedBytes; }
  foldedUsage() {
    if (this.usage) return this.usage;
    try {
      const usage = this.evidence.wireLogPath ? kimiWireUsage(this.evidence.wireLogPath) : null;
      if (usage && this.closed) this.usage = usage;
      return usage;
    }
    catch { return null; }
  }

  terminateProtocol(options?: { timedOut: boolean }): void {
    this.timedOut ||= options?.timedOut === true;
    this.evidence.refresh(false);
    const native = this.evidence.failureError;
    if (isNativeTimeout(native)) this.relay.fail(native);
    if (!this.timedOut && !this.pendingServerFailure) {
      const message = this.hasOutput ? "interrupted before verification" : "interrupted before harness evidence";
      this.relay.fail(new ExperimentFailure(Code.Protocol, message));
      this.evidence.stop(message);
    }
    this.relay.terminateProtocol();
  }

  /** Verify after the harness has flushed its wire log and before its home is removed. */
  complete(options?: { timedOut?: boolean }): Promise<void> {
    this.timedOut ||= options?.timedOut === true;
    return this.completePromise ??= this.verify();
  }

  private async verify(): Promise<void> {
    try {
      await this.reconcileServerFailure();
      this.finish();
      this.evidence.refresh();
      if (this.acp) {
        for (const frame of this.acp.frames((id) => this.evidence.nativeToolName(id))) this.evidence.accept(frame);
      }
      this.relay.finish();
      this.evidence.finish(undefined, { timedOut: this.timedOut });
      // A failed turn ends an ACP prompt with `end_turn`; the wire log keeps the real reason (kimi-acp-home.ts).
      const turnFailure = this.acp && this.evidence.wireLogPath ? kimiAcpTurnFailure(this.evidence.wireLogPath) : null;
      if (turnFailure !== null) throw new ExperimentFailure(Code.Protocol, turnFailure);
    } catch (error) { this.relay.fail(error); }
    this.foldedUsage();
    this.preserveHarnessLog();
    if (this.relay.failureError) throw this.relay.failureError;
  }

  private reconcileServerFailure(): Promise<void> {
    if (!this.pendingServerFailure) return Promise.resolve();
    return this.reconciliation ??= (async () => {
      const deadline = Date.now() + PIPE_GIVE_UP_MS;
      let previousSize: number | undefined, quietSince = Date.now();
      while (true) {
        this.evidence.refresh(false);
        const path = this.evidence.wireLogPath;
        let size: number | undefined;
        try { size = path ? statSync(path).size : undefined; } catch { /* Evidence reports invalid logs. */ }
        const now = Date.now();
        if (this.harnessActive || size !== previousSize) { previousSize = size; quietSince = now; }
        quietSince = Math.max(quietSince, this.harnessExitedAt);
        if ((!this.harnessActive && now - quietSince >= WIRE_FLUSH_QUIET_MS) || now >= deadline) break;
        await Bun.sleep(WIRE_FLUSH_POLL_MS);
      }
      this.finalizeServerFailure();
    })();
  }

  private finalizeServerFailure(): void {
    if (!this.pendingServerFailure) return;
    this.evidence.refresh(false);
    // Preference order (review round 100): a native timeout the wire log
    // proves, then a substantive failure that arrived while the exit was
    // pending, then any wire-log evidence failure (a malformed or
    // inconsistent log the flush wait found: protocol, result-changed,
    // harness-log-missing, or call-id-unresolved codes), and only then
    // the generic server exit — never the exit over a real finding.
    const native = this.evidence.failureError, original = this.pendingServerFailure,
      later = this.laterFailure;
    this.pendingServerFailure = undefined;
    this.laterFailure = undefined;
    this.serverFailureFinalized = true;
    this.relay.fail(isNativeTimeout(native) ? native : later ?? native ?? original);
  }

  preserveHarnessLog(): void {
    if (this.logCopied) return;
    this.logCopied = true;
    copyExperimentHarnessLog("kimi", this.recordingPath, this.relay.runId,
      () => this.evidence.wireLogPath ?? discoverKimiWireLog(this.kimiHome, false), this.relay.record);
  }

  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      await finalizeAllAsync(null, [() => this.closeProtocol(), () => this.evidence.stop(), () => this.preserveHarnessLog(), () => this.relay.close()]);
    })();
  }
  closeSync(): void {
    this.harnessActive = false; this.abort = undefined;
    this.removeFailureListener?.(); this.removeFailureListener = undefined;
    this.finalizeServerFailure();
    finalizeAll(null, [() => this.evidence.stop(), () => this.preserveHarnessLog(), () => this.relay.closeSync()]);
  }
}
