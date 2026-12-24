/**
 * One experiment run of a harness on the OpenAI chat wire whose evidence
 * is the provider requests themselves (Droid, OpenHands).
 *
 * The run owns three things: the loopback relay in front of the probe
 * server (src/experiment-relay.ts), a provider capture between the harness
 * and the override endpoint (src/experiment-meter-capture.ts), and the
 * harness's own stdout sink, which it wraps so the adapter's result fold
 * is unchanged. The adapter supplies a profile (experiment-chat-content.ts)
 * and a `plant` step that writes the harness's private server entry once
 * the relay's address is known.
 *
 * A relay call takes its native id from the captured provider response
 * that asked for it: same tool, same server input, not claimed before.
 */
import { ExperimentHttpRelay } from "./experiment-relay.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { ExperimentSpec } from "./experiment-mcp.js";
import { capturePrefix } from "./experiment-capture.js";
import { matchingCapturedCalls, verifyChatExperimentEvidence, type ChatExperimentProfile } from "./experiment-chat-content.js";
import type { CapturedExchange, ExperimentProviderCapture } from "./experiment-meter-capture.js";
import { MAX_CAPTURE_BYTES, type StdoutSink } from "./process-runner.js";
import { foldedSinkUsage } from "./plain-unwrap/common.js";
import type { ResultUsageBlock, RunRequest, RunResult } from "./types.js";

export type ChatExperimentRelay = Pick<ExperimentHttpRelay, "token" | "url" | "spec" | "recordingPath" |
  "calls" | "toolDefinitions" | "record" | "failureError" | "resolveCallId" | "validateResult" |
  "onFailure" | "start" | "preloadInventory" | "finish" | "fail" | "terminateProtocol" | "close" | "closeSync" | "noteRunOutcome">;
export type ChatExperimentCapture = Pick<ExperimentProviderCapture, "calls" | "exchanges" | "snapshot" | "close">;

const IDENTITY_WINDOW_MS = 10_000;
const IDENTITY_POLL_MS = 25;

export interface ChatExperimentOptions {
  /** The adapter's own stdout sink (a stream fold), or null. */
  inner: StdoutSink | null;
  /** The prompt for a harness that reads it on stdin, else null. */
  stdin: string | null;
  /** Set when the private configuration must name each tool: the relay reads
   * the server's tools before launch, asking for this MCP protocol revision. */
  preloadProtocol?: string;
  /** Writes the harness's private server entry; runs after the relay listens. */
  plant(relay: ChatExperimentRelay): void;
  /** Removes whatever the adapter created for this run. */
  finalize(): void;
  relay?: ChatExperimentRelay;
}

/** Names the recording in a `--result-json` envelope. */
export function withExperimentRecording(result: RunResult, request: RunRequest, recording: string): RunResult {
  if (!request.resultJson) return result;
  try {
    const envelope = JSON.parse(result.stdout);
    if (envelope?.codemux === undefined) return result;
    envelope.codemux.recording = recording;
    return { ...result, stdout: `${JSON.stringify(envelope)}\n` };
  } catch { return result; }
}

export class ChatExperimentRun implements StdoutSink {
  readonly relay: ChatExperimentRelay;
  private capture = "";
  private bytes = 0;
  private finished = false;
  private interrupted = false;
  private preparing?: Promise<void>;
  private completing?: Promise<void>;
  private closing?: Promise<void>;
  private evidence?: CapturedExchange[];
  private evidenceCopied = false;
  private finalized = false;
  private verified = false;
  private removeFailureListener?: () => void;
  private readonly claimed = new Set<string>();

  constructor(private readonly profile: ChatExperimentProfile, spec: ExperimentSpec, cwd: string,
    environment: NodeJS.ProcessEnv, private readonly provider: ChatExperimentCapture,
    private readonly options: ChatExperimentOptions) {
    this.relay = options.relay ?? new ExperimentHttpRelay(spec, cwd, environment);
    this.relay.resolveCallId = (call) => this.resolveNativeCall(call);
    this.relay.validateResult = (result) => profile.assertResult(result);
  }

  get recordingPath(): string { return this.relay.recordingPath; }
  get capturedOutput(): string { return this.capture; }
  get hasOutput(): boolean { return this.bytes > 0; }
  get scanSurface(): string { return this.capture + "\n" + JSON.stringify(this.evidence ?? []); }
  get innerSink(): StdoutSink | null { return this.options.inner; }

  prepare(): Promise<void> {
    return this.preparing ??= (async () => {
      try {
        await this.relay.start();
        if (this.options.preloadProtocol !== undefined) await this.relay.preloadInventory(this.options.preloadProtocol);
        this.options.plant(this.relay);
      } catch (error) { this.relay.fail(error); throw error; }
    })();
  }

  start(write: (text: string) => void, end: () => void, abort: () => void, cwd?: string): void {
    this.removeFailureListener = this.relay.onFailure(abort);
    if (this.relay.failureError) { abort(); return; }
    // A sink with a start() owns the child's stdin (process-stdin-repeat.ts).
    if (this.options.inner?.start) { this.options.inner.start(write, end, abort, cwd); return; }
    if (this.options.stdin != null) write(this.options.stdin);
    end();
  }
  push(chunk: string): void {
    this.options.inner?.push(chunk);
    if (this.finished) return;
    this.capture += capturePrefix(chunk, Math.max(0, MAX_CAPTURE_BYTES - this.bytes));
    this.bytes += Buffer.byteLength(chunk);
  }
  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    this.interrupted ||= options?.timedOut === true || options?.aborted === true;
    this.finished = true;
    return this.options.inner ? this.options.inner.finish(options) : this.capture;
  }
  /** The inner fold's usage, for the launcher's receipts (plain-unwrap/common.ts). */
  foldedUsage(): ResultUsageBlock | null { return foldedSinkUsage(this.options.inner ?? undefined); }
  keptBytes(): number { return this.options.inner ? this.options.inner.keptBytes() : this.bytes; }
  closeProtocol(): void | Promise<void> {
    this.removeFailureListener?.();
    this.removeFailureListener = undefined;
    return this.options.inner?.closeProtocol?.();
  }
  terminateProtocol(options?: { timedOut: boolean }): void {
    this.interrupted = true;
    this.options.inner?.terminateProtocol?.(options);
    this.relay.terminateProtocol();
  }

  private async resolveNativeCall(call: { name: string; input: unknown }): Promise<string> {
    const deadline = Date.now() + IDENTITY_WINDOW_MS;
    for (;;) {
      if (this.relay.failureError) throw this.relay.failureError;
      const available = matchingCapturedCalls(this.profile, this.relay.spec.name, call, this.provider.calls())
        .filter((entry) => !this.claimed.has(entry.id));
      if (available.length > 1) {
        throw new ExperimentFailure(Code.CallIdUnresolved, `${this.profile.harness} parallel calls with identical arguments are ambiguous`);
      }
      const id = available[0]?.id;
      if (id) { this.claimed.add(id); return id; }
      // The harness can reach the server before the capture has folded the
      // streamed response that asked for the call.
      if (this.interrupted || Date.now() >= deadline) {
        throw new ExperimentFailure(Code.CallIdUnresolved, `${this.profile.harness} MCP request lacks a native call identity`);
      }
      await new Promise((resolve) => setTimeout(resolve, IDENTITY_POLL_MS));
    }
  }

  complete(options?: { timedOut: boolean }): Promise<void> {
    this.interrupted ||= options?.timedOut === true;
    return this.completing ??= (async () => {
      try {
        if (this.interrupted) throw new ExperimentFailure(Code.HarnessLogMissing, `${this.profile.harness} experiment capture was interrupted`);
        this.evidence = await this.provider.exchanges();
        verifyChatExperimentEvidence(this.profile, this.relay, this.evidence);
        this.verified = true;
        this.relay.finish();
      } catch (error) { this.relay.fail(error); }
      if (this.relay.failureError) throw this.relay.failureError;
    })();
  }

  private preserveEvidence(): void {
    if (this.evidenceCopied) return;
    this.evidenceCopied = true;
    try {
      this.relay.record("harness_stdout", { bytes_base64: Buffer.from(this.capture).toString("base64") });
      // A run that verified recorded each request as evidence. One that did
      // not keeps what the capture read, unjudged, for the operator.
      if (!this.verified) {
        for (const exchange of this.evidence ?? this.provider.snapshot()) this.relay.record(`${this.profile.harness}_provider_exchange_unverified`, { ...exchange });
      }
    } catch (error) { this.relay.fail(error); }
  }
  private finalizeOnce(): void {
    if (this.finalized) return;
    this.finalized = true;
    this.options.finalize();
  }
  close(): Promise<void> {
    void this.closeProtocol();
    this.preserveEvidence();
    return this.closing ??= (async () => {
      try { await this.provider.close(); } catch (error) { this.relay.fail(error); }
      // Cleanup failures belong in run_end before the relay closes it.
      try { this.finalizeOnce(); } catch (error) { this.relay.fail(error); }
      await this.relay.close();
    })();
  }
  closeSync(): void {
    void this.closeProtocol();
    this.preserveEvidence();
    void this.provider.close().catch(() => undefined);
    try { this.relay.closeSync(); } finally { this.finalizeOnce(); }
  }
}
