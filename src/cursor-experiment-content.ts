/**
 * What a Cursor experiment run reads from cursor-agent's stream-json
 * output (2026.12.10, live 2026-12-13).
 *
 * An MCP tool call is two `tool_call` events with one `call_id`:
 * `subtype: "started"` before the client asks the server, and `subtype:
 * "completed"` once the client holds the answer. Both carry
 * `tool_call.mcpToolCall.args` with `providerIdentifier` (the server's
 * name in mcp.json), `toolName` (the server's own tool name) and `args`
 * (the model's arguments); the completed one adds
 * `result.success.content`, a list of `{ text: { text } }` blocks, and
 * `result.success.isError`. A call the client refused or could not make
 * has `result.rejected` or `result.error` instead. Beside the call, the
 * `tool_call` object holds bookkeeping keys (`toolCallId`, `startedAtMs`,
 * `hookAdditionalContexts`), so the kind is its one key ending in
 * `ToolCall`.
 *
 * The model can also name a tool the server does not have (live: the
 * model asked for `GetMcpTools`), or Cursor's own discovery server
 * (`cursor`, tool `GetDynamicTools`), which the run's permission file
 * rejects. The client answers those itself with `result.error` or
 * `result.rejected` and sends the experiment server nothing; such a call
 * is recorded (`cursor_client_refused_call`) and is no delivery. A call
 * the experiment server never received that still holds a result fails
 * the run.
 *
 * The model runs on Cursor's servers, so codemux cannot read the request
 * that carries a result to the model. The completed event is what the
 * Cursor client holds for that request; the delivery records name this
 * boundary (`cursor-client-tool-result`).
 */
import { isDeepStrictEqual } from "node:util";
import { ExperimentFailure, ExperimentFailureCode as Code, type ExperimentRecord } from "./experiment-records.js";
import { recordVerifiedDeliveries } from "./experiment-delivery-records.js";
import type { ExperimentRelayCall } from "./experiment-relay.js";
import type { JsonObject } from "./experiment-server.js";

export const CURSOR_EXPERIMENT_BOUNDARY = "cursor-client-tool-result";
/** The one built-in tool a `--tools none` run keeps: it answers nothing. */
const NO_OP_TOOL = "reflectToolCall";

export interface CursorMcpCallEvent {
  id: string;
  phase: "started" | "completed";
  server: string;
  tool: string;
  input: unknown;
  /** Completed only: the text blocks joined as the relay joins them, or null when the call did not succeed. */
  text: string | null;
  isError: boolean;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

/** One stdout line as an event object; a line that is no JSON object fails the run. */
export function cursorExperimentEvent(line: string): JsonObject {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor stdout holds a line that is not JSON"); }
  const event = object(parsed);
  if (event === undefined) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor stdout holds a line that is not an object");
  return event;
}

/** The kind of a `tool_call` event: the one key of its `tool_call` object that ends in `ToolCall`. */
export function cursorToolKind(event: JsonObject): string | undefined {
  const call = object(event.tool_call);
  const keys = call === undefined ? [] : Object.keys(call).filter((key) => key.endsWith("ToolCall"));
  return keys.length === 1 ? keys[0] : undefined;
}

/** The MCP call a `tool_call` event describes; undefined for any other event. A malformed MCP event throws. */
export function cursorMcpCallEvent(event: JsonObject): CursorMcpCallEvent | undefined {
  if (event.type !== "tool_call" || cursorToolKind(event) !== "mcpToolCall") return undefined;
  const body = object(object(event.tool_call)!.mcpToolCall);
  const args = object(body?.args);
  const phase = event.subtype;
  if (typeof event.call_id !== "string" || event.call_id === "" || (phase !== "started" && phase !== "completed") ||
      args === undefined || typeof args.providerIdentifier !== "string" || typeof args.toolName !== "string") {
    throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor MCP tool event lacks a call id, a phase, a server or a tool name");
  }
  let text: string | null = null;
  let isError = false;
  if (phase === "completed") {
    const success = object(object(body!.result)?.success);
    if (success !== undefined && Array.isArray(success.content)) {
      const blocks = success.content.map((block: unknown) => object(object(block)?.text)?.text);
      if (blocks.every((block: unknown) => typeof block === "string")) text = blocks.join("\n\n");
      isError = success.isError === true;
    }
  }
  return { id: event.call_id, phase, server: args.providerIdentifier, tool: args.toolName, input: args.args ?? {}, text, isError };
}

/** A server result this run can verify: text blocks only, and no error flag. */
export function assertCursorExperimentResult(result: JsonObject): void {
  const content: unknown = result.content;
  if (!Array.isArray(content) || content.length === 0 ||
      content.some((block) => object(block)?.type !== "text" || typeof object(block)?.text !== "string" ||
        Object.keys(object(block)!).some((key) => key !== "type" && key !== "text"))) {
    throw new ExperimentFailure(Code.UnsupportedResult, "Cursor experiment results must be plain text blocks");
  }
  if (result.isError === true) throw new ExperimentFailure(Code.UnsupportedResult, "Cursor experiment results cannot carry isError");
}

function relayText(call: ExperimentRelayCall): string {
  return (call.result!.content as JsonObject[]).map((block) => block.text as string).join("\n\n");
}

export interface CursorExperimentEvidenceSource {
  spec: { name: string };
  calls: readonly ExperimentRelayCall[];
  record: ExperimentRecord;
}

/**
 * Checks the whole capture against the relay's calls, then records one
 * delivery per call. Fails when the capture is truncated, has no single
 * successful result line, names a tool other than the experiment server's
 * (the no-op answer tool aside), or when a call's two events and the
 * relay's record of it differ in server, tool, arguments or result text.
 * `completedAt` holds the arrival time of each completed event, in seconds.
 */
export function verifyCursorExperimentEvidence(source: CursorExperimentEvidenceSource, stdout: string,
  completedAt: ReadonlyMap<string, number> = new Map()): void {
  if (!stdout.endsWith("\n")) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor stdout is truncated");
  const calls = new Map<string, ExperimentRelayCall>();
  for (const call of source.calls) {
    if (!call.call_id || calls.has(call.call_id) || !call.result) throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor relay call is incomplete or repeated");
    calls.set(call.call_id, call);
  }
  const started = new Set<string>(), completed = new Set<string>();
  const deliveries: { id: string; t: number }[] = [];
  let ended = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = cursorExperimentEvent(line);
    if (ended) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor emitted events after its result line");
    if (event.type === "result") {
      if (event.subtype !== "success" || event.is_error !== false) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor run did not succeed");
      ended = true;
      continue;
    }
    if (event.type !== "tool_call") continue;
    const native = cursorMcpCallEvent(event);
    if (native === undefined) {
      if (cursorToolKind(event) === NO_OP_TOOL) continue;
      throw new ExperimentFailure(Code.UnknownTool, `Cursor called a tool outside the experiment server: ${cursorToolKind(event) ?? "unknown"}`);
    }
    const call = calls.get(native.id);
    if (call !== undefined && (native.server !== source.spec.name || native.tool !== call.name || !isDeepStrictEqual(native.input, call.input ?? {}))) {
      throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor stdout call differs from the relay call");
    }
    if (native.phase === "started") {
      if (started.has(native.id)) throw new ExperimentFailure(Code.CallIdUnresolved, "Cursor started one call twice");
      started.add(native.id);
      continue;
    }
    if (!started.has(native.id) || completed.has(native.id)) throw new ExperimentFailure(Code.ResultChanged, "Cursor completed a call that has no single start");
    if (call === undefined) {
      // The experiment server never saw this call: a tool it does not
      // have, or another server's (live: Cursor's own `cursor` discovery
      // server, which the permission file rejects). The client may hold
      // no result for it.
      if (native.text !== null) {
        throw new ExperimentFailure(native.server === source.spec.name ? Code.ResultChanged : Code.UnknownTool,
          "Cursor holds a result for a call the experiment server never received");
      }
      completed.add(native.id);
      source.record("cursor_client_refused_call", { call_id: native.id, server: native.server, tool: native.tool, input: native.input as JsonObject });
      continue;
    }
    if (native.text === null || native.isError || native.text !== relayText(call)) {
      throw new ExperimentFailure(Code.ResultChanged, "Cursor holds a result that differs from the server's");
    }
    completed.add(native.id);
    deliveries.push({ id: native.id, t: completedAt.get(native.id) ?? Date.now() / 1000 });
  }
  if (!ended) throw new ExperimentFailure(Code.HarnessLogMissing, "Cursor stdout has no result line");
  for (const id of started) {
    if (!completed.has(id)) throw new ExperimentFailure(Code.ResultChanged, "A Cursor tool call started and never completed");
  }
  for (const id of calls.keys()) {
    if (!completed.has(id)) throw new ExperimentFailure(Code.ResultChanged, "A relay call has no completed Cursor tool event");
  }
  recordVerifiedDeliveries(source, "cursor", calls, deliveries, CURSOR_EXPERIMENT_BOUNDARY);
}
