/**
 * The experiment MCP run of aider.
 *
 * Aider 0.86.2 has no MCP client (aider/coders/base_coder.py: functions
 * is None; aider/models.py send_completion builds tools only from coder
 * functions; aider/args.py has no MCP option). Codemux therefore runs the
 * tool calls itself, in the tool loop that stands in for the provider
 * endpoint of the run (tool-loop/chat-loop.ts). The loop is the MCP
 * client of the shared relay, so the relay's records (inventory, calls,
 * server results) are the ones every other harness has.
 *
 * What the model received is known exactly, because codemux builds every
 * provider request of the run. Each request body is recorded
 * (`aider_provider_request`) and checked before it is sent: its tools must
 * equal the server's inventory, every tool call in its history must be one
 * the model made, and every tool message must hold the server's text
 * unchanged. A request's history holds the calls of its own harness
 * request only (aider keeps the final answers, never the tool calls), so
 * the n-th use of a model ID in it is the n-th call with that ID made in
 * that harness request. A provider that repeats an ID in a later harness
 * request does not make the two calls one. A result counts as delivered when the endpoint accepted a
 * request that carries it. `model_tool_result` and `result_comparison`
 * are written after all checks passed, with the evidence boundary
 * `captured-provider-request`.
 *
 * Requires a provider override: the loop needs an OpenAI-compatible
 * endpoint to stand in for.
 */
import { isDeepStrictEqual } from "node:util";
import { ExperimentHttpRelay } from "./experiment-relay.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { ExperimentSpec } from "./experiment-mcp.js";
import type { JsonObject } from "./experiment-server.js";
import { recordVerifiedDeliveries } from "./experiment-delivery-records.js";
import { createPiMcpHttpTransport } from "./pi-mcp-http.js";
import { ChatToolLoop, type LoopObserver, type LoopTool, type LoopToolSource } from "./tool-loop/chat-loop.js";
import { finalizeAll, finalizeAllAsync } from "./run-finalizers.js";

export type AiderExperimentRelay = Pick<ExperimentHttpRelay, "token" | "url" | "spec" | "recordingPath" | "calls" | "toolDefinitions" |
  "record" | "failureError" | "resolveCallId" | "validateResult" | "onFailure" | "start" | "finish" | "fail" | "noteRunOutcome" | "terminateProtocol" | "close" | "closeSync">;

const MCP_PROTOCOL_VERSION = "2025-06-18";

/** One plain text block is the only result with an exact string form in a tool message. */
export function assertAiderExperimentResult(value: JsonObject): void {
  if (Object.keys(value).some((key) => !["content", "isError"].includes(key)) ||
      !Array.isArray(value.content) || value.content.length !== 1 ||
      value.content[0]?.type !== "text" || typeof value.content[0]?.text !== "string" ||
      Object.keys(value.content[0]).some((key) => !["type", "text"].includes(key)) ||
      (value.isError !== undefined && typeof value.isError !== "boolean")) {
    throw new ExperimentFailure(Code.UnsupportedResult, "aider experiment requires one plain text result block");
  }
}

interface NativeCall { name: string; raw: string; input?: unknown; error?: string;
  /** The harness request the call was made in, by the signal the loop gives it. */
  exchange: AbortSignal | undefined }

/** Owns the relay, the tool loop, and the evidence of one launch. The
 * adapter constructs it in prepareRun, so the loop's URL exists when the
 * child environment is built; the launcher awaits prepare before the
 * spawn, complete after the capture, and close in cleanup. */
export class AiderExperimentRun implements LoopToolSource, LoopObserver {
  readonly relay: AiderExperimentRelay;
  readonly loop: ChatToolLoop;
  /** The loop has no stdout of its own: aider's output reaches the adapter unchanged. */
  readonly capturedOutput = "";
  readonly hasOutput = false;
  private transport?: ReturnType<typeof createPiMcpHttpTransport>;
  private inventory: LoopTool[] = [];
  /** Every tool call the model made, by the ID the relay knows it by. */
  private readonly native = new Map<string, NativeCall>();
  /** The model's own ID of each call, which a provider may repeat between requests. */
  private readonly modelIds = new Map<string, string[]>();
  private readonly delivered = new Set<string>();
  private readonly deliveries: { id: string; t: number }[] = [];
  private requests = 0;
  private preparing?: Promise<void>;
  private completing?: Promise<void>;
  private closing?: Promise<void>;
  private interrupted = false;

  constructor(spec: ExperimentSpec, cwd: string, environment: NodeJS.ProcessEnv, upstreamBaseUrl: string,
    relay?: AiderExperimentRelay, send?: (request: Request) => Promise<Response>) {
    this.relay = relay ?? new ExperimentHttpRelay(spec, cwd, environment);
    this.relay.validateResult = assertAiderExperimentResult;
    this.relay.resolveCallId = async (call, request) => {
      const id = request.params?._meta?.["codemux/callId"];
      const made = typeof id === "string" ? this.native.get(id) : undefined;
      if (typeof id !== "string" || made === undefined || made.name !== call.name || !isDeepStrictEqual(made.input, call.input)) {
        throw new ExperimentFailure(Code.CallIdUnresolved, "aider relay request matches no tool call the model made");
      }
      return id;
    };
    this.loop = new ChatToolLoop(upstreamBaseUrl, this, { observer: this, ...(send === undefined ? {} : { send }) });
    try { this.loop.start(); } catch (error) { this.relay.fail(error); this.relay.closeSync(); throw error; }
  }

  get recordingPath(): string { return this.relay.recordingPath; }
  get url(): string { return this.loop.url; }
  get servedModel(): string | null { return this.loop.servedModel; }

  prepare(): Promise<void> {
    return this.preparing ??= (async () => {
      try {
        await this.relay.start();
        const transport = this.transport = createPiMcpHttpTransport(this.relay.url, this.relay.token);
        await transport.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {},
          clientInfo: { name: "codemux-tool-loop", version: "1" } });
        await transport.notify("notifications/initialized");
        await transport.request("tools/list");
        const definitions = this.relay.toolDefinitions;
        if (definitions === undefined || definitions.length === 0) throw new ExperimentFailure(Code.InventoryMismatch, "aider experiment has no tool inventory");
        this.inventory = definitions.map((tool) => ({ name: tool.name as string,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as JsonObject }));
      } catch (error) { this.relay.fail(error); throw error; }
    })();
  }

  async tools(): Promise<readonly LoopTool[]> {
    await this.prepare();
    return this.inventory;
  }

  /** An error the loop itself answers a call with: the server was not asked. */
  private modelError(id: string, made: NativeCall, message: string): string {
    made.error = message;
    this.relay.record("model_tool_error", { call_id: id, name: made.name, error: message });
    return message;
  }

  async call(name: string, rawArguments: string, modelId: string, exchange?: AbortSignal): Promise<string> {
    if (this.relay.failureError) throw this.relay.failureError;
    const seen = this.modelIds.get(modelId) ?? [];
    const id = seen.length === 0 ? modelId : `${modelId}#${seen.length + 1}`;
    if (modelId === "" || this.native.has(id)) throw new ExperimentFailure(Code.CallIdUnresolved, "the model's tool call has no usable ID");
    this.modelIds.set(modelId, [...seen, id]);
    const made: NativeCall = { name, raw: rawArguments, exchange };
    this.native.set(id, made);
    this.relay.record("aider_native_call", { call_id: id, model_call_id: modelId, name, arguments: rawArguments });
    if (!this.inventory.some((tool) => tool.name === name)) return this.modelError(id, made, `codemux: no tool named ${JSON.stringify(name)} exists`);
    try {
      const parsed: unknown = JSON.parse(rawArguments === "" ? "{}" : rawArguments);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      made.input = parsed;
    } catch { return this.modelError(id, made, "codemux: the tool call arguments are not a JSON object"); }
    try {
      const result = await this.transport!.request("tools/call", { name, arguments: made.input, _meta: { "codemux/callId": id } }) as JsonObject;
      assertAiderExperimentResult(result);
      return result.content[0].text as string;
    } catch (error) { this.relay.fail(error); throw this.relay.failureError ?? error; }
  }

  /** Checks one provider request before it is sent, and records its bytes.
   * `exchange` names the harness request the body belongs to. */
  request(bytes: Uint8Array, exchange?: AbortSignal): readonly string[] {
    try {
      const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as JsonObject;
      const tools: JsonObject[] = Array.isArray(body.tools) ? body.tools : [];
      const declared = tools.map((tool) => ({ name: tool.function?.name, ...(tool.function?.description === undefined ? {} : { description: tool.function.description }),
        parameters: tool.function?.parameters }));
      if (tools.some((tool) => tool.type !== "function") || !isDeepStrictEqual(declared, this.inventory)) {
        throw new ExperimentFailure(Code.InventoryMismatch, "the provider request does not declare exactly the server's tools");
      }
      // Tool calls and results of this request, in order. The harness's own
      // history holds none: it never saw them. So each one was made in this
      // harness request, and a model ID is matched among those calls only.
      const pending: string[] = [];
      const carried: string[] = [];
      const uses = new Map<string, number>();
      for (const message of body.messages as JsonObject[]) {
        if (message.role === "assistant") for (const call of message.tool_calls ?? []) {
          const ids = (this.modelIds.get(call.id) ?? []).filter((made) => this.native.get(made)?.exchange === exchange);
          const id = ids[uses.get(call.id) ?? 0];
          uses.set(call.id, (uses.get(call.id) ?? 0) + 1);
          const made = id === undefined ? undefined : this.native.get(id);
          if (id === undefined || made === undefined || made.name !== call.function?.name || made.raw !== call.function?.arguments) {
            throw new ExperimentFailure(Code.CallIdUnresolved, "the provider request holds a tool call the model did not make");
          }
          pending.push(id);
        }
        if (message.role !== "tool") continue;
        const id = pending.shift();
        const made = id === undefined ? undefined : this.native.get(id);
        if (id === undefined || made === undefined || !(this.modelIds.get(message.tool_call_id) ?? []).includes(id)) {
          throw new ExperimentFailure(Code.CallIdUnresolved, "the provider request holds a tool result without its call");
        }
        const served = made.error ?? this.relay.calls.find((call) => call.call_id === id)?.result?.content?.[0]?.text;
        if (typeof served !== "string" || message.content !== served) {
          throw new ExperimentFailure(Code.ResultChanged, "the provider request does not hold the server's result unchanged");
        }
        if (made.error === undefined) carried.push(id);
      }
      if (pending.length > 0) throw new ExperimentFailure(Code.Protocol, "the provider request holds a tool call without its result");
      this.relay.record("aider_provider_request", { bytes_base64: Buffer.from(bytes).toString("base64"), wire_api: "chat" });
      return carried;
    } catch (error) { this.relay.fail(error); throw this.relay.failureError ?? error; }
  }

  accepted(token: unknown): void {
    this.requests++;
    for (const id of token as readonly string[]) {
      if (this.delivered.has(id)) continue;
      const t = Date.now() / 1000;
      this.relay.record("tool_result_delivered", { call_id: id, t });
      this.delivered.add(id);
      this.deliveries.push({ id, t });
    }
  }

  interruptBeforeEvidence(): void { this.interrupted = true; }

  complete(options?: { timedOut: boolean }): Promise<void> {
    this.interrupted ||= options?.timedOut === true;
    return this.completing ??= (async () => {
      try {
        if (this.interrupted) throw new ExperimentFailure(Code.HarnessLogMissing, "aider experiment run was interrupted");
        if (this.loop.failureError) throw this.loop.failureError;
        if (this.requests === 0) throw new ExperimentFailure(Code.HarnessLogMissing, "no model request passed through the tool loop");
        this.relay.finish();
        const calls = this.relay.calls;
        if (calls.some((call) => !call.call_id || !this.delivered.has(call.call_id))) {
          throw new ExperimentFailure(Code.HarnessLogMissing, "a server result was not delivered in an accepted provider request");
        }
        recordVerifiedDeliveries(this.relay, "aider", new Map(calls.map((call) => [call.call_id!, call])), this.deliveries);
      } catch (error) { this.relay.fail(error); }
      if (this.relay.failureError) throw this.relay.failureError;
    })();
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      await finalizeAllAsync(null, [() => this.loop.stop(), () => this.transport?.close(), () => this.relay.close()]);
    })();
  }

  closeSync(): void { finalizeAll(null, [() => this.loop.stopSync(), () => this.relay.closeSync()]); }
}
