/**
 * The native evidence reader for an agy experiment run: the conversation
 * database agy itself writes. agy 1.5.25, read 2026-12-07 (binary type
 * descriptors and a live run on Linux):
 *
 * - `<HOME>/.gemini/antigravity-cli/conversations/<conversation_id>.db` is
 *   SQLite. Table `gen_metadata(idx, data, size)` holds one protobuf
 *   `exa.cortex_pb.CortexStepGeneratorMetadata` per model call; its field 1
 *   is `ChatModelMetadata`: `message_prompts` (2), `tools` (8),
 *   `response_model` (19).
 * - `ChatToolDefinition`: `name` (1), `description` (2),
 *   `json_schema_string` (3). An eager MCP tool is declared to the model
 *   as `mcp_<server>_<tool>`; its description gains the line "This is a
 *   tool from the <server> MCP server." and its schema the required
 *   string property `toolSummary`, which agy removes before it calls the
 *   server, and `additionalProperties: false` at the top level when the
 *   server's schema does not set that keyword.
 * - `ChatMessagePrompt`: `source` (2; 4 is a tool result), `prompt` (3),
 *   `tool_calls` (6), `tool_call_id` (7), `tool_result_is_error` (9),
 *   `step_idx` (18). `ChatToolCall`: `id` (1), `name` (2),
 *   `arguments_json` (3).
 *
 * This is the harness's own record of each model request, written before
 * the request is converted to the provider's wire format. A tool result
 * is proven only once a later model request carries it.
 */

import { isDeepStrictEqual } from "node:util";
import { Database } from "bun:sqlite";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { ExperimentRelayCall } from "./experiment-relay.js";
import type { JsonObject } from "./experiment-server.js";

export const AGY_EXPERIMENT_SCHEMA = "agy-tool-summary";
export const AGY_EVIDENCE_BOUNDARY = "agy-generation-record";
export const AGY_EXPERIMENT_PREFIX = "agy-error-header";
/** What agy puts before the text of a result the server marked isError. */
export const AGY_ERROR_HEADER = "Encountered error in tool execution: ";
/** agy's own argument check, before any request to the server: the stream
 * error starts with the first text, the model's result with the second
 * (live, 2026-12-08: "invalid arguments:\n- at '/quantity': got string, want integer"). */
export const AGY_INVALID_ARGUMENTS = "invalid arguments:";
export const AGY_VALIDATION_HEADER = "Encountered error in tool validation: ";
const TOOL_SUMMARY = "toolSummary";
/** agy's own tools that stay declared under an agent with `tools: []`:
 * the two MCP resource tools and the background-task manager. A call of
 * `manage_task` is a tool step outside the experiment and fails the run;
 * the resource tools follow AGY_RESOURCE_TOOLS below. */
export const AGY_RESIDUAL_TOOLS: ReadonlySet<string> = new Set(["list_resources", "read_resource", "manage_task"]);
/** The two of them that only read an MCP server's resources. A call that
 * names the experiment server is allowed (the relay serves no resources). */
export const AGY_RESOURCE_TOOLS: ReadonlySet<string> = new Set(["list_resources", "read_resource"]);
/** A step agy refused itself. `header` is what precedes `error` in the
 * model's result (the execution header when absent). `parameters`, set
 * for an experiment call agy's schema check rejected, are the arguments
 * the stream displayed for it. */
export interface AgyRefusedStep { name: string; error: string; header?: string; parameters?: unknown }
export interface AgyResourceRead { step: number; nativeId: string; name: string; input: unknown; output: string }
const SOURCE_TOOL_RESULT = 4;
const MAX_ROWS = 100_000;

type Field = { number: number; wire: number; value: bigint | Buffer };

/** One protobuf message's fields, in wire order. Throws on a truncated or
 * malformed message: evidence that does not parse proves nothing. */
export function protobufFields(bytes: Buffer): Field[] {
  const fields: Field[] = [];
  let at = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (at >= bytes.length || shift > 63n) throw new Error("truncated protobuf varint");
      const byte = bytes[at++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
  };
  while (at < bytes.length) {
    const key = varint();
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (number === 0) throw new Error("protobuf field number zero");
    if (wire === 0) fields.push({ number, wire, value: varint() });
    else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > bytes.length) throw new Error("truncated protobuf fixed field");
      fields.push({ number, wire, value: bytes.subarray(at, at + size) });
      at += size;
    } else if (wire === 2) {
      const size = Number(varint());
      if (at + size > bytes.length) throw new Error("truncated protobuf length-delimited field");
      fields.push({ number, wire, value: bytes.subarray(at, at + size) });
      at += size;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
  return fields;
}

const bytesOf = (fields: Field[], number: number): Buffer[] =>
  fields.filter((field) => field.number === number && field.wire === 2).map((field) => field.value as Buffer);
/** A singular field: a conforming decoder takes the last occurrence, this
 * one refuses a second, so no reader can see another value than it did. */
function single(fields: Field[], number: number, wire: number): Field | undefined {
  const found = fields.filter((field) => field.number === number);
  if (found.length > 1 || (found.length === 1 && found[0]!.wire !== wire)) throw new Error(`protobuf field ${number} is repeated or mistyped`);
  return found[0];
}
const textOf = (fields: Field[], number: number): string | undefined => (single(fields, number, 2)?.value as Buffer | undefined)?.toString("utf8");
const intOf = (fields: Field[], number: number): number | undefined => {
  const field = single(fields, number, 0);
  if (field === undefined) return undefined;
  // A uint64 above the safe integer range would be rounded by Number():
  // the evidence is refused, never recorded as a nearby count (review 24).
  if ((field.value as bigint) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`protobuf field ${number} is above the safe integer range`);
  return Number(field.value as bigint);
};

export interface AgyToolDefinition { name: string; description: string; schema: string }
/** `position` is the message's place in its request. */
export interface AgyToolCall { id: string; name: string; arguments: string; position?: number }
export interface AgyToolResult { toolCallId: string; prompt: string; isError: boolean; stepIndex?: number; position?: number }
/** `ModelUsageStats` (ChatModelMetadata field 4; descriptor read in the
 * 1.5.29 binary): `input_tokens` (2) leaves out the cache reads,
 * `output_tokens` (3) includes thinking, `cache_write_tokens` (4),
 * `cache_read_tokens` (5). */
export interface AgyRequestUsage { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface AgyModelRequest {
  index: number;
  /** Absent on a request that recorded no token count: it got no answer. */
  usage?: AgyRequestUsage;
  tools: AgyToolDefinition[];
  calls: AgyToolCall[];
  results: AgyToolResult[];
  responseModel?: string;
}

/** One `gen_metadata` row as the fields the verification reads. */
export function parseAgyModelRequest(index: number, data: Buffer): AgyModelRequest {
  const chat = single(protobufFields(data), 1, 2)?.value as Buffer | undefined;
  const request: AgyModelRequest = { index, tools: [], calls: [], results: [] };
  // Every row agy writes carries this field; without it the row could hold
  // a request this check cannot see.
  if (!chat) throw new Error(`model request ${index} has no chat metadata`);
  const fields = protobufFields(chat);
  request.responseModel = textOf(fields, 19);
  const usage = single(fields, 4, 2)?.value as Buffer | undefined;
  const stats = usage ? protobufFields(usage) : [];
  if ([2, 3, 4, 5].some((number) => intOf(stats, number) !== undefined)) {
    request.usage = { input: intOf(stats, 2) ?? 0, output: intOf(stats, 3) ?? 0, cacheWrite: intOf(stats, 4) ?? 0, cacheRead: intOf(stats, 5) ?? 0 };
  }
  for (const raw of bytesOf(fields, 8)) {
    const tool = protobufFields(raw);
    request.tools.push({ name: textOf(tool, 1) ?? "", description: textOf(tool, 2) ?? "", schema: textOf(tool, 3) ?? "" });
  }
  for (const [position, raw] of bytesOf(fields, 2).entries()) {
    const message = protobufFields(raw);
    for (const rawCall of bytesOf(message, 6)) {
      const call = protobufFields(rawCall);
      request.calls.push({ id: textOf(call, 1) ?? "", name: textOf(call, 2) ?? "", arguments: textOf(call, 3) ?? "", position });
    }
    const toolCallId = textOf(message, 7);
    if (intOf(message, 2) === SOURCE_TOOL_RESULT && toolCallId !== undefined) {
      request.results.push({ toolCallId, prompt: textOf(message, 3) ?? "", isError: intOf(message, 9) === 1,
        stepIndex: intOf(message, 18), position });
    }
  }
  return request;
}

/** Every model request the conversation database recorded, oldest first. */
export function readAgyModelRequests(path: string): AgyModelRequest[] {
  let database: Database | undefined;
  try {
    database = new Database(path, { readonly: true });
    const rows = database.query("SELECT idx, data FROM gen_metadata ORDER BY idx LIMIT ?").all(MAX_ROWS + 1) as Array<{ idx: number; data: Uint8Array | null }>;
    // Every row is read or the run fails: a row past the bound or without
    // data could hold a request this check never saw.
    if (rows.length > MAX_ROWS) throw new Error(`more than ${MAX_ROWS} model requests`);
    return rows.map((row) => {
      if (!row.data) throw new Error(`model request ${row.idx} has no data`);
      return parseAgyModelRequest(row.idx, Buffer.from(row.data));
    });
  } catch (error) {
    throw new ExperimentFailure(Code.HarnessLogMissing, `agy conversation database is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  } finally { database?.close(); }
}

/** The name agy declares an eager MCP tool under. */
export function agyExperimentToolName(server: string, tool: string): string { return `mcp_${server}_${tool}`; }

/** The text agy places in the model request for a text-only MCP result:
 * the blocks joined by newlines, after the error header when the server
 * marked the result isError. */
export function agyExperimentResultText(result: JsonObject): string {
  return (result.isError === true ? AGY_ERROR_HEADER : "") + (result.content as JsonObject[]).map((block) => String(block.text)).join("\n");
}

/** Only results agy passes through as text are comparable: text blocks,
 * no annotations, nothing empty (agy substitutes its own text for media
 * and offloads resources to files). */
export function assertAgyExperimentResult(result: JsonObject): void {
  const content = result.content as unknown;
  if (!Array.isArray(content) || content.length === 0 || content.some((block: JsonObject) =>
    !block || block.type !== "text" || typeof block.text !== "string" || block.text.length === 0 ||
      Object.keys(block).some((key) => key !== "type" && key !== "text"))) {
    throw new ExperimentFailure(Code.UnsupportedResult, "agy experiment results must be nonempty, unannotated text blocks");
  }
}

function parseJson(text: string, label: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new ExperimentFailure(Code.Protocol, `agy ${label} is not valid JSON`); }
}

/** The declaration of one relay tool as agy sends it: the server line in
 * the description and the required `toolSummary` string property. */
function assertDeclaration(server: string, definition: JsonObject, native: AgyToolDefinition): JsonObject {
  const expectedDescription = `This is a tool from the ${server} MCP server.\n${typeof definition.description === "string" ? definition.description : ""}`;
  if (native.description !== expectedDescription) {
    throw new ExperimentFailure(Code.InventoryMismatch, `agy changed the description of experiment tool ${String(definition.name)}`);
  }
  const schema = parseJson(native.schema, `schema of ${native.name}`) as JsonObject;
  const original = (definition.inputSchema ?? {}) as JsonObject;
  if (original.properties && Object.hasOwn(original.properties, TOOL_SUMMARY)) {
    throw new ExperimentFailure(Code.InventoryMismatch, `experiment tool ${String(definition.name)} declares ${TOOL_SUMMARY}, which agy reserves`);
  }
  const added = schema?.properties?.[TOOL_SUMMARY];
  if (!added || added.type !== "string" || Object.keys(added).some((key) => key !== "type" && key !== "description")) {
    throw new ExperimentFailure(Code.InventoryMismatch, `agy declared experiment tool ${String(definition.name)} without its ${TOOL_SUMMARY} property`);
  }
  if (!Array.isArray(schema.required) || !schema.required.includes(TOOL_SUMMARY)) {
    throw new ExperimentFailure(Code.InventoryMismatch, `agy declared experiment tool ${String(definition.name)} with an optional ${TOOL_SUMMARY}`);
  }
  const { [TOOL_SUMMARY]: _summary, ...properties } = schema.properties as JsonObject;
  const required = Array.isArray(schema.required) ? schema.required.filter((name: unknown) => name !== TOOL_SUMMARY) : schema.required;
  const restored: JsonObject = { ...schema, properties, required };
  if (original.properties === undefined && Object.keys(properties).length === 0) delete restored.properties;
  if (original.required === undefined && Array.isArray(required) && required.length === 0) delete restored.required;
  // agy closes an object schema that says nothing about extra properties.
  const closed = !Object.hasOwn(original, "additionalProperties") && restored.additionalProperties === false;
  if (closed) delete restored.additionalProperties;
  if (!isDeepStrictEqual(restored, original)) {
    throw new ExperimentFailure(Code.InventoryMismatch, `agy changed the schema of experiment tool ${String(definition.name)}`);
  }
  return { [TOOL_SUMMARY]: added, ...(closed ? { additionalProperties: false } : {}) };
}

export interface AgyEvidenceRelay {
  spec: { name: string };
  calls: readonly ExperimentRelayCall[];
  toolDefinitions: readonly JsonObject[] | undefined;
  record(kind: string, fields: JsonObject): void;
}

/** Checks every recorded model request against the relay: the declared
 * experiment tools equal the inventory, and each relay call's arguments
 * and result are the ones the model request carries. Returns the calls in
 * relay order with the native tool call ID that carried each.
 * `deniedBuiltins` maps each step the stream showed refused by agy
 * itself to its tool name and refusal message: a built-in under the
 * planted deny rule, or an experiment call agy's schema check rejected
 * (AgyRefusedStep). Every built-in call in the record that is not a
 * resource read must be one of those, by step and by name, and its
 * recorded result must be that refusal as an error; a refused experiment
 * call must match in the same way, and in its arguments (`display` puts
 * the recorded arguments into the stream's display form).
 * `resources.steps` are stream steps that must be resource reads of the
 * experiment server, with the name and parameters the stream gave them
 * (both may be empty); each one found in the record, and agreeing with
 * what the stream showed, is appended to `resources.found`. */
export function verifyAgyExperimentEvidence(relay: AgyEvidenceRelay, requests: readonly AgyModelRequest[],
  stepOf: (call: ExperimentRelayCall) => number,
  deniedBuiltins: ReadonlyMap<number, AgyRefusedStep> = new Map(),
  resources: { steps: ReadonlyMap<number, { name: string; parameters: unknown }>; found: AgyResourceRead[] } = { steps: new Map(), found: [] },
  display: (input: unknown) => unknown = (input) => input): Array<{ call: ExperimentRelayCall; nativeId: string; output: string }> {
  const server = relay.spec.name;
  const definitions = relay.toolDefinitions ?? [];
  const expected = new Map(definitions.map((definition) => [agyExperimentToolName(server, String(definition.name)), definition]));
  const declared = requests.filter((request) => request.tools.length > 0);
  if (declared.length === 0) throw new ExperimentFailure(Code.HarnessLogMissing, "agy recorded no model request with tool declarations");
  let recorded = false;
  for (const request of declared) {
    const names = request.tools.map((tool) => tool.name);
    const experiment = request.tools.filter((tool) => tool.name.startsWith("mcp_"));
    // The experiment agent leaves only these of agy's own tools declared.
    // Anything else (search_web, run_command, the lazy call_mcp_tool) means
    // the agent did not apply.
    const builtin = names.filter((name) => !name.startsWith("mcp_") && !AGY_RESIDUAL_TOOLS.has(name));
    if (builtin.length > 0) {
      throw new ExperimentFailure(Code.InventoryMismatch, `agy model request ${request.index} declares built-in tools outside the experiment: ${builtin.join(", ")}`);
    }
    if (names.includes("call_mcp_tool") || experiment.length !== expected.size ||
        new Set(experiment.map((tool) => tool.name)).size !== experiment.length ||
        experiment.some((tool) => !expected.has(tool.name))) {
      throw new ExperimentFailure(Code.InventoryMismatch,
        `agy model request ${request.index} declares MCP tools [${names.filter((name) => name.startsWith("mcp_") || name === "call_mcp_tool").join(", ")}], not the experiment inventory [${[...expected.keys()].join(", ")}]`);
    }
    const additions = experiment.map((tool) => ({ name: tool.name, added: assertDeclaration(server, expected.get(tool.name)!, tool) }));
    if (!recorded) {
      recorded = true;
      relay.record("harness_top_level_tools", { tools: Object.fromEntries(names.map((name) => [name, expected.has(name) ? "experiment" : "builtin"])),
        t: Date.now() / 1000 });
      relay.record("inventory_comparison", { equal: true, harness_schema: AGY_EXPERIMENT_SCHEMA, request_index: request.index, declarations: additions });
    }
  }
  const calls = new Map<string, AgyToolCall>();
  const results = new Map<number, AgyToolResult>();
  /** The first request that carries each call, and its message position there. */
  const callSeen = new Map<string, [request: number, position: number]>();
  /** The request that delivered each step's result. */
  const resultSeen = new Map<number, number>();
  for (const request of requests) {
    // A request lists each call once; a second entry under one ID would
    // let one relay call stand for two.
    if (new Set(request.calls.map((call) => call.id)).size !== request.calls.length) {
      throw new ExperimentFailure(Code.Protocol, `agy model request ${request.index} lists a tool call ID twice`);
    }
    // Only a request that declares its tools was checked above: one
    // without declarations must not deliver a call or a result.
    if (request.tools.length === 0 && (request.calls.length > 0 || request.results.length > 0)) {
      throw new ExperimentFailure(Code.InventoryMismatch, `agy model request ${request.index} carries tool calls without tool declarations`);
    }
    for (const call of request.calls) {
      const known = calls.get(call.id);
      if (known && (known.name !== call.name || known.arguments !== call.arguments)) throw new ExperimentFailure(Code.Protocol, `agy recorded tool call ${call.id} inconsistently`);
      calls.set(call.id, call);
      if (!callSeen.has(call.id)) callSeen.set(call.id, [request.index, call.position ?? 0]);
    }
    for (const result of request.results) {
      // A tool result without its step cannot be matched to any call.
      if (result.stepIndex === undefined) throw new ExperimentFailure(Code.Protocol, `agy model request ${request.index} carries a tool result without a step`);
      // The first request that carries a result is its delivery to the
      // model. A later request may hold a compacted history.
      if (results.has(result.stepIndex)) {
        // A later request may repeat the result in a compacted history; the
        // delivering request itself holds it once.
        if (resultSeen.get(result.stepIndex) === request.index) throw new ExperimentFailure(Code.Protocol, `agy model request ${request.index} carries two results for step ${result.stepIndex}`);
        continue;
      }
      // The call precedes its result: in an earlier request, or earlier in
      // this one's messages.
      const [callRequest, callPosition] = callSeen.get(result.toolCallId) ?? [Infinity, 0];
      if (callRequest > request.index || (callRequest === request.index && callPosition >= (result.position ?? 0))) {
        throw new ExperimentFailure(Code.Protocol, `agy model request ${request.index} carries the result of tool call ${result.toolCallId} before the call`);
      }
      results.set(result.stepIndex, result);
      resultSeen.set(result.stepIndex, request.index);
    }
  }
  const verified: Array<{ call: ExperimentRelayCall; nativeId: string; output: string }> = [];
  const claimed = new Set<string>();
  for (const call of relay.calls) {
    const step = stepOf(call);
    const result = results.get(step);
    if (!result) throw new ExperimentFailure(Code.HarnessLogMissing, `no agy model request carries the result of experiment call ${call.relay_index} (step ${step})`);
    const native = calls.get(result.toolCallId);
    if (!native || claimed.has(native.id)) throw new ExperimentFailure(Code.Protocol, `agy tool call ${result.toolCallId} is missing or matched twice`);
    claimed.add(native.id);
    if (native.name !== agyExperimentToolName(server, call.name)) {
      throw new ExperimentFailure(Code.Protocol, `agy tool call ${native.id} names ${native.name}, not experiment tool ${call.name}`);
    }
    const sent = parseJson(native.arguments, `arguments of ${native.id}`) as JsonObject;
    if (!sent || typeof sent !== "object" || Array.isArray(sent)) throw new ExperimentFailure(Code.Protocol, `agy tool call ${native.id} has non-object arguments`);
    if (typeof sent[TOOL_SUMMARY] !== "string") throw new ExperimentFailure(Code.Protocol, `agy tool call ${native.id} carries no ${TOOL_SUMMARY} string`);
    const { [TOOL_SUMMARY]: _summary, ...argumentsSent } = sent;
    if (!isDeepStrictEqual(argumentsSent, call.input)) {
      throw new ExperimentFailure(Code.Protocol, `the experiment server received other arguments than the model sent in agy tool call ${native.id}`);
    }
    if (!call.result) throw new ExperimentFailure(Code.Protocol, `experiment call ${call.relay_index} has no server result`);
    if (result.prompt !== agyExperimentResultText(call.result) || result.isError !== (call.result.isError === true)) {
      relay.record("result_comparison", { call_id: call.call_id ?? null, equal: false, harness: "agy", native_call_id: native.id });
      throw new ExperimentFailure(Code.ResultChanged, `agy changed the result of experiment call ${call.relay_index} before the model request`);
    }
    verified.push({ call, nativeId: native.id, output: result.prompt });
  }
  const nativeExperimentCalls = [...calls.values()].filter((call) => call.name.startsWith("mcp_"));
  // A built-in call in the record is one the stream showed refused by the
  // planted deny rule, or it is a tool the stream never reported.
  // Every tool result the model saw belongs to a relay call or to a
  // built-in refusal: nothing else may have reached the model as a result.
  const relaySteps = new Set(relay.calls.map(stepOf));
  for (const [step, result] of results) {
    if (!relaySteps.has(step) && !deniedBuiltins.has(step) && !resources.steps.has(step)) {
      throw new ExperimentFailure(Code.UnknownTool, `agy model request carries a tool result at step ${step} (${result.toolCallId}) that no experiment call or refusal explains`);
    }
  }
  const stepOfCallId = new Map([...results].map(([step, result]) => [result.toolCallId, step]));
  // One call, one result: a second step answering the same call ID would
  // hide behind the first in every check below.
  if (stepOfCallId.size !== results.size) throw new ExperimentFailure(Code.Protocol, "agy recorded two results for one tool call ID");
  /** Experiment calls agy refused itself; they have no relay call. */
  let refusedExperimentCalls = 0;
  for (const call of calls.values()) {
    const step = stepOfCallId.get(call.id);
    const denied = step === undefined ? undefined : deniedBuiltins.get(step);
    const result = step === undefined ? undefined : results.get(step);
    if (call.name.startsWith("mcp_")) {
      if (!denied) continue;
      // The model must have received agy's validation error itself.
      if (denied.name !== call.name || !result?.isError || result.prompt !== `${denied.header ?? AGY_ERROR_HEADER}${denied.error}`) {
        throw new ExperimentFailure(Code.Protocol, `agy's record of the refused experiment call at step ${step} differs from its stream`);
      }
      // And the arguments the stream showed are the recorded call's. Only
      // when the stream stated them: a frame may state none, and the
      // rejected arguments need not be an object or even valid JSON.
      if (denied.parameters !== undefined) {
        let sent: unknown;
        try { sent = JSON.parse(call.arguments); } catch { sent = undefined; }
        const { [TOOL_SUMMARY]: _summary, ...argumentsSent } = (sent && typeof sent === "object" && !Array.isArray(sent) ? sent : {}) as JsonObject;
        if (!sent || typeof sent !== "object" || Array.isArray(sent) || !isDeepStrictEqual(display(argumentsSent), denied.parameters)) {
          throw new ExperimentFailure(Code.Protocol, `agy's record of the refused experiment call at step ${step} has other arguments than its stream`);
        }
      }
      refusedExperimentCalls++;
      continue;
    }
    if (step !== undefined && result && resources.steps.has(step)) {
      // A resource read: one of the two resource tools, of this server.
      const input = parseJson(call.arguments, `arguments of ${call.id}`) as JsonObject | null;
      if (!AGY_RESOURCE_TOOLS.has(call.name) || input?.ServerName !== server) {
        throw new ExperimentFailure(Code.UnknownTool, `agy step ${step} is a call of ${call.name}, not a resource read of the experiment server`);
      }
      // Whatever the stream did say about the step agrees with the record.
      const shown = resources.steps.get(step)!;
      const shownServer = (shown.parameters as JsonObject | null | undefined)?.ServerName;
      if ((shown.name !== "" && shown.name !== call.name) || (shownServer !== undefined && shownServer !== input.ServerName)) {
        throw new ExperimentFailure(Code.Protocol, `agy's stream and its record disagree about step ${step} (${shown.name || "unnamed"} against ${call.name})`);
      }
      resources.found.push({ step, nativeId: call.id, name: call.name, input, output: result.prompt });
      continue;
    }
    // The model must have received the refusal itself: an error result
    // whose text is the stream's refusal message, not some tool output.
    if (!denied || denied.name !== call.name || !result?.isError || result.prompt !== `${denied.header ?? AGY_ERROR_HEADER}${denied.error}`) {
      throw new ExperimentFailure(Code.UnknownTool, `agy recorded a call of the built-in tool ${call.name} that its stream did not show refused by rule`);
    }
  }
  // A refusal the stream showed must have reached the model: its call and
  // its result are in the record (the loop below checks their content).
  for (const [step, denied] of deniedBuiltins) {
    const result = results.get(step);
    if (!result || calls.get(result.toolCallId)?.name !== denied.name) {
      throw new ExperimentFailure(Code.HarnessLogMissing, `no agy model request carries the refusal of ${denied.name} at step ${step}`);
    }
  }
  // Each step the stream left to the database is in it.
  for (const step of resources.steps.keys()) {
    if (!resources.found.some((read) => read.step === step)) {
      throw new ExperimentFailure(Code.UnknownTool, `agy stream step ${step} names no tool, and no recorded resource read explains it`);
    }
  }
  if (nativeExperimentCalls.length - refusedExperimentCalls !== relay.calls.length) {
    throw new ExperimentFailure(Code.Protocol, `agy recorded ${nativeExperimentCalls.length - refusedExperimentCalls} MCP tool calls; the relay served ${relay.calls.length}`);
  }
  return verified;
}
