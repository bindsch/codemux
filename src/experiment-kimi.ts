import { isDeepStrictEqual } from "node:util";
import { relative, sep } from "node:path";
import { assertKimiResult, kimiContentParts, kimiObject, kimiOutputParts, kimiStatusParts, kimiWithoutHeader } from "./experiment-kimi-content.js";
import { KimiWireParser, type KimiAssistantFrame, type KimiNativeCall } from "./experiment-kimi-parser.js";
import { KimiWireCursor } from "./experiment-kimi-wire.js";
import { ExperimentFailure, ExperimentFailureCode as Code, experimentFailure, type ExperimentRecord } from "./experiment-records.js";
import type { ExperimentRelayCall } from "./experiment-relay.js";
import type { JsonObject } from "./experiment-server.js";
import { parseKimiStreamLine } from "./session/kimi-session.js";
import { experimentToolTimeoutSeconds } from "./experiment-mcp.js";
import { internalBoundMs } from "./throttle.js";

export { kimiToolName } from "./experiment-kimi-content.js";
export interface KimiEvidenceRelay {
  spec: { name: string; accept_harness_prefix?: string[]; tool_timeout_seconds?: number };
  toolNames: ReadonlySet<string>;
  toolDefinitions: readonly JsonObject[] | undefined;
  calls: ExperimentRelayCall[];
  record: ExperimentRecord;
}
interface EvidenceOptions { kimiHome: string; onFailure?: (error: Error) => void; callIdTimeoutMs?: number }
export const WIRE_POLL_MS = 250;
const CALL_ID_TIMEOUT_MS = 5000;

export class ExperimentKimiEvidence {
  private readonly parser: KimiWireParser;
  private readonly cursor: KimiWireCursor;
  private timer?: ReturnType<typeof setInterval>;
  private waiters = new Set<() => void>();
  private stdoutResults = new Map<string, string>();
  private stdoutCalls = new Map<string, { name: string; input: unknown }>();
  private stdoutAssistants: KimiAssistantFrame[] = [];
  private identified = new Map<number, KimiNativeCall>();
  private matchedNativeIds = new Set<string>();
  private fifoNativeIds = new Set<string>();
  private fifoGroups = new Map<number, Set<number>>();
  private sessionId?: string;
  private finished = false;
  private liveError?: ExperimentFailure;
  private finishError?: ExperimentFailure;

  constructor(private readonly relay: KimiEvidenceRelay, private readonly options: EvidenceOptions) {
    this.parser = new KimiWireParser(relay.spec.name, () => relay.toolNames, relay.record, () => relay.toolDefinitions,
      experimentToolTimeoutSeconds(relay.spec) * 1000, () => relay.calls);
    this.cursor = new KimiWireCursor(options.kimiHome, (line) => this.parser.accept(line));
    this.poll();
    if (!this.liveError) { this.timer = setInterval(() => this.poll(), WIRE_POLL_MS); this.timer.unref(); }
  }

  get wireLogPath(): string | undefined { return this.cursor.path; }
  /** The qualified tool name the wire log recorded for a native call id (experiment-kimi-acp-reader.ts). */
  nativeToolName(callId: string): string | undefined { return this.parser.calls.find((call) => call.callId === callId)?.qualified; }

  accept(frame: unknown): void {
    if (this.sessionId !== undefined) {
      throw new ExperimentFailure(Code.Protocol, "Kimi stream-json frame followed terminal session.resume_hint");
    }
    const event = kimiObject(frame);
    if (!event) throw new ExperimentFailure(Code.Protocol, "Kimi stream-json frame must be an object");
    const parsed = parseKimiStreamLine(JSON.stringify(event), { knownSessionId: this.sessionId ?? null });
    if (parsed.kind === "grammar_error") throw new ExperimentFailure(Code.Protocol, `Kimi stream-json: ${parsed.message}`);
    if (parsed.kind === "resume_hint") {
      this.sessionId = parsed.sessionId;
    } else if (parsed.kind === "tool_result") {
      this.relay.record("harness_tool_result", { tool_call_id: event.tool_call_id, call_id: event.tool_call_id, content: event.content, item: event });
      if (typeof event.tool_call_id !== "string" || !event.tool_call_id.trim() || typeof event.content !== "string" || this.stdoutResults.has(event.tool_call_id)) {
        throw new ExperimentFailure(Code.Protocol, "Duplicate or malformed Kimi stdout tool result");
      }
      this.stdoutResults.set(event.tool_call_id, event.content);
    } else if (parsed.kind === "assistant") {
      for (const call of parsed.toolCalls) {
        this.parser.assertToolAllowed(call.name);
        if (this.stdoutCalls.has(call.callId)) throw new ExperimentFailure(Code.Protocol, "Duplicate Kimi stdout assistant tool call ID");
        this.stdoutCalls.set(call.callId, { name: call.name, input: call.input });
      }
      this.stdoutAssistants.push({ text: parsed.text ?? "", callIds: parsed.toolCalls.map((call) => call.callId) });
    } else if (event.type === "error" || event.role === "error") {
      throw new ExperimentFailure(Code.Protocol, `Kimi stream-json reported an error: ${String(event.message ?? event.error ?? "unknown")}`);
    }
  }

  resolveCallId(call: ExperimentRelayCall): Promise<string> {
    const deadline = this.options.callIdTimeoutMs ?? internalBoundMs(CALL_ID_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (error?: ExperimentFailure, id?: string) => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(check);
        if (error) reject(error); else resolve(id!);
      };
      const check = () => {
        if (this.liveError || this.finishError) { settle(this.liveError ?? this.finishError); return; }
        if (this.finished) { settle(new ExperimentFailure(Code.CallIdUnresolved, "Kimi evidence closed before native call ID resolution")); return; }
        try {
          const native = this.matchCall(call);
          if (native) settle(undefined, native.callId);
        } catch (error) { settle(experimentFailure(error)); }
      };
      this.waiters.add(check);
      timer = setTimeout(() => settle(new ExperimentFailure(Code.CallIdUnresolved,
        `Kimi native call ID unresolved for relay call ${call.relay_index} after ${deadline} ms`)), deadline);
      check();
    });
  }

  private matchCall(call: ExperimentRelayCall): KimiNativeCall | undefined {
    const identified = this.identified.get(call.relay_index);
    if (identified) return identified;
    for (const earlier of this.relay.calls) {
      if (earlier.relay_index >= call.relay_index) break;
      if (!this.identified.has(earlier.relay_index) && call.name === earlier.name && isDeepStrictEqual(call.input, earlier.input) && !this.matchCall(earlier)) return undefined;
    }
    const matches = this.parser.calls.filter((candidate) => !candidate.modelToolError && !candidate.harnessRejectedArgs && !this.matchedNativeIds.has(candidate.callId) &&
      call.name === candidate.name && isDeepStrictEqual(call.input, candidate.input));
    const peers = this.relay.calls.filter((other) => other !== call &&
      (other.call_id === undefined || other.result === undefined) && call.name === other.name && isDeepStrictEqual(call.input, other.input));
    if (matches.length > 1 || peers.length > 0) {
      matches.forEach((native) => this.fifoNativeIds.add(native.callId));
      peers.filter((peer) => !this.identified.has(peer.relay_index)).forEach((peer) => { peer.correlation = "fifo"; });
      call.correlation = "fifo";
    }
    const native = matches[0];
    if (native) {
      call.correlation = call.correlation === "fifo" || this.fifoNativeIds.has(native.callId) ? "fifo" : "exact";
      if (call.correlation === "fifo") this.groupFifoCalls(call, peers);
      this.relay.record("tool_call_identified", { relay_index: call.relay_index, call_id: native.callId, name: call.name, input: call.input,
        correlation: call.correlation });
      this.identified.set(call.relay_index, native);
      this.matchedNativeIds.add(native.callId);
    }
    return native;
  }

  private groupFifoCalls(call: ExperimentRelayCall, peers: ExperimentRelayCall[]): void {
    const group = new Set<number>();
    for (const peer of [call, ...peers.filter((candidate) => candidate.correlation === "fifo")]) {
      group.add(peer.relay_index);
      for (const index of this.fifoGroups.get(peer.relay_index) ?? []) group.add(index);
    }
    for (const index of group) this.fifoGroups.set(index, group);
  }

  private poll(notifyFailure = true): void {
    if (this.finished || this.liveError) return;
    try { this.cursor.poll(); }
    catch (error) {
      this.liveError = experimentFailure(error);
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      if (notifyFailure) this.options.onFailure?.(this.liveError);
    }
    for (const notify of [...this.waiters]) notify();
  }

  refresh(notifyFailure = true): void { this.poll(notifyFailure); }
  get failureError(): ExperimentFailure | undefined { return this.liveError ?? this.finishError; }

  finish(path?: string, options?: { timedOut?: boolean }): void {
    if (this.finished) { if (this.finishError ?? this.liveError) throw this.finishError ?? this.liveError; return; }
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    try {
      if (this.liveError) throw this.liveError;
      if (!this.relay.spec.accept_harness_prefix?.includes("kimi-wall-time")) {
        throw new ExperimentFailure(Code.Protocol, 'Kimi experiment MCP requires accept_harness_prefix: ["kimi-wall-time"]');
      }
      const wirePath = this.cursor.finish(path);
      const sessionDirectory = this.sessionId?.startsWith("session_") ? this.sessionId : `session_${this.sessionId}`;
      const segments = relative(this.options.kimiHome, wirePath).split(sep);
      if (this.sessionId && !isDeepStrictEqual(segments, ["sessions", segments[1], sessionDirectory, "agents", "main", "wire.jsonl"])) {
        throw new ExperimentFailure(Code.HarnessLogMissing, "Kimi stdout session ID does not match the discovered wire log");
      }
      this.relay.record("harness_wire_log", { path: wirePath, session_id: this.sessionId ?? null });
      this.parser.finish(options);
      this.verifyResults();
    } catch (error) { this.finishError = experimentFailure(error); throw this.finishError; }
    finally { this.finished = true; for (const notify of [...this.waiters]) notify(); }
  }

  private verifyResults(): void {
    if (this.stdoutCalls.size !== this.parser.calls.length || this.parser.calls.some((native) => {
      const stdout = this.stdoutCalls.get(native.callId);
      // A call Kimi rejected for unparseable arguments carries the RAW
      // string on stdout (parseToolArguments never guesses) and `{}` on
      // the wire, so the inputs cannot be deeply equal; the parser's own
      // finish() verified that raw string against the model message, or,
      // for a wire log without message records (Kimi 2.6.0 and newer),
      // against the loop event's `argsRaw`.
      // A rejected call's stdout string must be the assistant message's own
      // bytes (the parser kept them in nativeArguments), so two different
      // malformed strings under one call id cannot both pass (round 24, edges 1).
      return !stdout || stdout.name !== native.qualified ||
        (native.harnessRejectedArgs
          ? !rejectedArgumentsMatch(stdout.input, native.nativeArguments)
          : !isDeepStrictEqual(stdout.input, native.input));
    })) {
      throw new ExperimentFailure(Code.Protocol, "Kimi stdout assistant tool calls do not match wire tool.call IDs, names, and arguments");
    }
    if (!isDeepStrictEqual(this.stdoutAssistants, this.parser.assistantFrames())) {
      throw new ExperimentFailure(Code.Protocol, "Kimi stdout assistant text and calls do not match the same wire steps");
    }
    for (const call of this.parser.calls.filter((native) => native.modelToolError)) {
      if (!call.result || call.content === undefined || !this.stdoutResults.has(call.callId)) {
        throw new ExperimentFailure(Code.HarnessLogMissing, `Missing Kimi model or stdout unknown-tool error for ${call.callId}`);
      }
      if (this.stdoutResults.get(call.callId) !== call.result.output || !isDeepStrictEqual(kimiOutputParts(call.result.output), call.wireContent) ||
          !isDeepStrictEqual(kimiWithoutHeader(call.content, call.header ?? null), kimiStatusParts([{ type: "text", text: call.result.output }], true))) {
        throw new ExperimentFailure(Code.ResultChanged, `Kimi unknown-tool error changed between loop, model, and stdout for ${call.callId}`);
      }
    }
    // A call Kimi rejected for unparseable arguments was never dispatched,
    // so it owes no relay call — but it still owes its loop result, model
    // message, and stdout result, checked exactly like an unknown-tool
    // error's (round 23, edges 3).
    for (const call of this.parser.calls.filter((native) => native.harnessRejectedArgs)) {
      if (!call.result || call.content === undefined || !this.stdoutResults.has(call.callId)) {
        throw new ExperimentFailure(Code.HarnessLogMissing, `Missing Kimi model or stdout invalid-args error for ${call.callId}`);
      }
      if (this.stdoutResults.get(call.callId) !== call.result.output || !isDeepStrictEqual(kimiOutputParts(call.result.output), call.wireContent) ||
          !isDeepStrictEqual(kimiWithoutHeader(call.content, call.header ?? null), kimiStatusParts([{ type: "text", text: call.result.output }], true))) {
        throw new ExperimentFailure(Code.ResultChanged, `Kimi invalid-args error changed between loop, model, and stdout for ${call.callId}`);
      }
    }
    if (this.parser.calls.filter((native) => !native.modelToolError && !native.harnessRejectedArgs).length !== this.relay.calls.length || this.stdoutResults.size !== this.parser.calls.length) {
      throw new ExperimentFailure(Code.HarnessLogMissing, "Kimi wire, stdout, and relay call counts do not agree");
    }
    let changed = false;
    const usedResults = new Set<number>();
    for (const [index, call] of this.relay.calls.entries()) {
      const native = this.matchCall(call);
      if (call.relay_index !== index || !native || call.name !== native.name || !isDeepStrictEqual(call.input, native.input) || (call.call_id !== undefined && call.call_id !== native.callId)) {
        throw new ExperimentFailure(Code.CallIdUnresolved, `Kimi wire does not match relay call ${index} by native ID, name, and arguments`);
      }
      assertKimiResult(call.result);
      if (!native.result || native.content === undefined || !this.stdoutResults.has(native.callId)) {
        throw new ExperimentFailure(Code.HarnessLogMissing, `Missing Kimi delivery, model, or stdout evidence for ${native.callId}`);
      }
      const group = call.correlation === "fifo" ? this.fifoGroups.get(call.relay_index) : undefined;
      const candidates = this.relay.calls.filter((peer) => (group ? group.has(peer.relay_index) : peer === call) && !usedResults.has(peer.relay_index));
      const source = candidates.find((peer) => this.resultMatches(native, peer.result)) ?? candidates[0];
      const equal = source !== undefined && this.resultMatches(native, source.result);
      if (source) usedResults.add(source.relay_index);
      this.relay.record("result_comparison", { call_id: native.callId, relay_index: index, equal,
        ...(group ? { server_relay_index: source?.relay_index ?? null } : {}),
        harness_prefix: "kimi-wall-time", header: native.header ?? null });
      changed ||= !equal;
    }
    if (changed) throw new ExperimentFailure(Code.ResultChanged, "Kimi model, loop, or stdout result changed or truncated the experiment server result");
  }

  private resultMatches(native: KimiNativeCall, result: unknown): boolean {
    assertKimiResult(result);
    const expected = kimiContentParts(result.content, native.qualified);
    const stdout = typeof native.result!.output === "string" ? native.result!.output : JSON.stringify(native.result!.output);
    return isDeepStrictEqual(kimiWithoutHeader(native.content!, native.header ?? null), kimiStatusParts(expected, result.isError === true)) &&
      isDeepStrictEqual(expected, native.wireContent) && isDeepStrictEqual(kimiOutputParts(native.result!.output), native.wireContent) &&
      stdout === this.stdoutResults.get(native.callId) && (result.isError === true) === (native.result!.isError === true);
  }

  stop(message = "interrupted before verification"): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const interrupted = !this.finished && !this.liveError;
    if (!this.finished) {
      this.finishError ??= this.liveError ?? new ExperimentFailure(Code.Protocol, message);
    }
    this.finished = true;
    if (interrupted) this.options.onFailure?.(this.finishError!);
    for (const notify of [...this.waiters]) notify();
  }
}

/** The stdout spelling of a Kimi-rejected call's arguments against the
 * assistant message's raw string: parseToolArguments hands over the parsed
 * object when the string parses and the raw string otherwise, so both
 * forms are the same bytes (round 35, contracts 1). */
function rejectedArgumentsMatch(stdoutInput: unknown, nativeArguments: string | undefined): boolean {
  if (nativeArguments === undefined) return false;
  if (stdoutInput === nativeArguments) return true;
  try {
    return isDeepStrictEqual(stdoutInput, JSON.parse(nativeArguments));
  } catch {
    return false;
  }
}

