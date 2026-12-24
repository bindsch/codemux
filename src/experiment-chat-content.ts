/**
 * Verifies an experiment run from captured chat-completions requests
 * (src/experiment-meter-capture.ts), for harnesses on the OpenAI chat wire
 * whose own logs do not show what the model received.
 *
 * The checks are the ones every experiment harness meets: the tools the
 * model was given are the probe server's, each call the model made reached
 * the server with the same arguments, and each result reached the model
 * unchanged. A profile states what one harness does differently, and each
 * difference is one the spec must accept by name (experiment-mcp.ts):
 * tools of the harness itself that stay in the request, tools that reach
 * the request only after the model loads them, a rebuilt input schema,
 * extra arguments, and a header before the result text.
 */
import { isDeepStrictEqual } from "node:util";
import { recordVerifiedDeliveries } from "./experiment-delivery-records.js";
import type { CapturedCall, CapturedExchange } from "./experiment-meter-capture.js";
import { ExperimentFailure, ExperimentFailureCode as Code, type ExperimentRecord } from "./experiment-records.js";
import type { ExperimentRelayCall } from "./experiment-relay.js";
import type { JsonObject } from "./experiment-server.js";

export interface ChatExperimentProfile {
  /** The harness's name in messages and record kinds ("droid"). */
  harness: string;
  /** The model-bound name of a server tool. */
  toolName(server: string, tool: string): string;
  /** The model-bound `parameters` of a server tool's input schema. */
  parameters(inputSchema: JsonObject): JsonObject;
  /** Tools of the harness itself that may stay in a request. Their calls
   * and results are recorded, never matched against the server. */
  harnessTools: ReadonlySet<string>;
  /** "all": every request carries every server tool. "loaded": a request
   * carries the server tools the model has loaded so far, and a call is
   * accepted only for a tool its request carried. */
  inventory: "all" | "loaded";
  /** For "loaded": the tool names a request's messages offer for loading.
   * Every server tool must be in the request's tools or in this list, and
   * the list may name no tool but the server's. */
  offered?(messages: readonly JsonObject[]): string[];
  /** The server input of a model call's arguments. */
  input(args: unknown): unknown;
  /** The model-bound contents accepted for a server result text. */
  contents(tool: string, text: string): unknown[];
  /** Refuses a server result the harness would not deliver unchanged. */
  assertResult(result: unknown): void;
}

export interface ChatExperimentSource {
  spec: { name: string };
  calls: readonly ExperimentRelayCall[];
  toolDefinitions: readonly JsonObject[] | undefined;
  record: ExperimentRecord;
}

function object(value: unknown, harness: string, code = Code.HarnessLogMissing): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ExperimentFailure(code, `${harness} evidence requires an object`);
  return value as JsonObject;
}

/** A successful single text block without metadata: the one result form
 * every chat-wire harness here delivers as the text itself. */
export function assertSingleTextResult(harness: string, value: unknown): void {
  const result = object(value, harness, Code.UnsupportedResult);
  if (Object.keys(result).some((key) => !["content", "isError"].includes(key)) ||
      (result.isError !== undefined && result.isError !== false) ||
      !Array.isArray(result.content) || result.content.length !== 1) {
    throw new ExperimentFailure(Code.UnsupportedResult, `${harness} preserves only a successful single text result without metadata or structuredContent`);
  }
  const block = object(result.content[0], harness, Code.UnsupportedResult);
  if (Object.keys(block).some((key) => key !== "type" && key !== "text") || block.type !== "text" || typeof block.text !== "string") {
    throw new ExperimentFailure(Code.UnsupportedResult, `${harness} requires an unannotated text block`);
  }
}

/** The model-bound tools the server inventory stands for, by name. */
export function expectedChatTools(profile: ChatExperimentProfile, source: ChatExperimentSource): Map<string, JsonObject> {
  if (!source.toolDefinitions?.length) throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} experiment has no server inventory`);
  const expected = new Map<string, JsonObject>();
  for (const tool of source.toolDefinitions) {
    if (typeof tool.name !== "string" || (tool.description !== undefined && typeof tool.description !== "string")) {
      throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} server inventory has invalid metadata`);
    }
    const name = profile.toolName(source.spec.name, tool.name);
    if (expected.has(name) || profile.harnessTools.has(name)) {
      throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} server inventory repeats a model-bound name or uses one of the harness's own`);
    }
    expected.set(name, { type: "function", function: { name, description: tool.description ?? "",
      parameters: profile.parameters(object(tool.inputSchema, profile.harness, Code.InventoryMismatch)) } });
  }
  return expected;
}

/** The call a model-bound tool call stands for among the captured ones,
 * for the relay's call-id resolver: same tool, same server input. */
export function matchingCapturedCalls(profile: ChatExperimentProfile, server: string,
  call: { name: string; input: unknown }, captured: readonly CapturedCall[]): CapturedCall[] {
  const name = profile.toolName(server, call.name);
  return captured.filter((entry) => entry.name === name && isDeepStrictEqual(profile.input(entry.input), call.input));
}

interface Walk {
  profile: ChatExperimentProfile;
  source: ChatExperimentSource;
  calls: Map<string, ExperimentRelayCall>;
  harnessCalls: Set<string>;
}

function relayCalls(profile: ChatExperimentProfile, source: ChatExperimentSource): Map<string, ExperimentRelayCall> {
  const calls = new Map<string, ExperimentRelayCall>();
  for (const call of source.calls) {
    if (!call.call_id || calls.has(call.call_id) || !call.result) {
      throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} relay call is incomplete or repeats its native ID`);
    }
    if (!source.toolDefinitions!.some((tool) => tool.name === call.name)) {
      throw new ExperimentFailure(Code.UnknownTool, `${profile.harness} relay call names an unknown tool`);
    }
    profile.assertResult(call.result);
    calls.set(call.call_id, call);
  }
  return calls;
}

/** The server calls among a message's tool calls. A call to one of the
 * harness's own tools is noted by id and returned as null. */
function messageCalls(walk: Walk, message: JsonObject): (string | null)[] {
  const { profile, source, calls } = walk;
  if (message.function_call !== undefined) throw new ExperimentFailure(Code.UnknownTool, `${profile.harness} provider message carries a legacy function call`);
  if (message.tool_calls === undefined || message.tool_calls === null) return [];
  if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) {
    throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} provider tool calls have an invalid role or shape`);
  }
  return message.tool_calls.map((value: unknown) => {
    const call = object(value, profile.harness, Code.CallIdUnresolved), fn = object(call.function, profile.harness, Code.CallIdUnresolved);
    if (call.type !== "function" || typeof call.id !== "string" || !call.id || typeof fn.name !== "string" || typeof fn.arguments !== "string") {
      throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} provider call lacks an id, a name, or serialized arguments`);
    }
    if (profile.harnessTools.has(fn.name)) { walk.harnessCalls.add(call.id); return null; }
    let args: unknown;
    try { args = JSON.parse(fn.arguments === "" ? "{}" : fn.arguments); }
    catch { throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} provider call arguments contain invalid JSON`); }
    const relayed = calls.get(call.id);
    if (!relayed || fn.name !== profile.toolName(source.spec.name, relayed.name) || !isDeepStrictEqual(profile.input(args), relayed.input)) {
      throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} model call identity, name, or arguments differ from the relay`);
    }
    return call.id;
  });
}

/** The server results a request's messages deliver, in order. */
function requestResults(walk: Walk, messages: unknown[]): string[] {
  const { profile, calls } = walk;
  const declared = new Set<string>(), results: string[] = [];
  for (const value of messages) {
    const message = object(value, profile.harness);
    if (!["system", "developer", "user", "assistant", "tool"].includes(message.role)) {
      throw new ExperimentFailure(Code.HarnessLogMissing, `${profile.harness} provider request contains an unsupported message role`);
    }
    for (const id of messageCalls(walk, message)) {
      if (id === null) continue;
      if (declared.has(id)) throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} provider request repeats a call ID`);
      declared.add(id);
    }
    if (message.role !== "tool" && message.tool_call_id === undefined) continue;
    if (message.role !== "tool" || typeof message.tool_call_id !== "string") {
      throw new ExperimentFailure(Code.ResultChanged, `${profile.harness} provider result lacks the tool role or its call ID`);
    }
    if (walk.harnessCalls.has(message.tool_call_id)) continue;
    const call = calls.get(message.tool_call_id);
    if (!call || !declared.has(message.tool_call_id) || results.includes(message.tool_call_id)) {
      throw new ExperimentFailure(Code.ResultChanged, `${profile.harness} provider result lacks a unique preceding call`);
    }
    const text = call.result!.content[0].text as string;
    if (!profile.contents(call.name, text).some((content) => isDeepStrictEqual(message.content, content))) {
      throw new ExperimentFailure(Code.ResultChanged, `${profile.harness} model-bound tool result text changed`);
    }
    results.push(message.tool_call_id);
  }
  if (declared.size !== results.length) throw new ExperimentFailure(Code.HarnessLogMissing, `${profile.harness} provider request contains a call without its result`);
  return results;
}

/** The names of the server tools a request carries, after checking each
 * tool in it: one of the harness's own, or a server tool unchanged. */
function requestInventory(profile: ChatExperimentProfile, expected: Map<string, JsonObject>, tools: unknown): Set<string> {
  if (!Array.isArray(tools)) throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} provider request has no tool list`);
  const present = new Set<string>();
  for (const tool of tools) {
    const name = tool?.function?.name;
    if (typeof name !== "string") throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} provider request has an unnamed tool`);
    if (profile.harnessTools.has(name)) continue;
    if (present.has(name) || !expected.has(name) || !isDeepStrictEqual(tool, expected.get(name))) {
      throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} model-bound inventory or input schema changed for ${name}`);
    }
    present.add(name);
  }
  if (profile.inventory === "all" && present.size !== expected.size) {
    throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} provider request lacks a server tool`);
  }
  return present;
}

function carriesToolContent(request: JsonObject, message: JsonObject): boolean {
  return (Array.isArray(request.tools) && request.tools.length > 0) || message.tool_calls !== undefined ||
    (request.messages as JsonObject[]).some((entry) => entry?.role === "tool" || entry?.tool_calls !== undefined || entry?.tool_call_id !== undefined);
}

/** Checks every captured exchange and writes the evidence records. A
 * request without tools and without tool messages is an auxiliary one
 * (a title, a summary) and is recorded apart. */
export function verifyChatExperimentEvidence(profile: ChatExperimentProfile, source: ChatExperimentSource, exchanges: readonly CapturedExchange[]): void {
  const expected = expectedChatTools(profile, source);
  const walk: Walk = { profile, source, calls: relayCalls(profile, source), harnessCalls: new Set() };
  const produced = new Set<string>(), delivered = new Set<string>(), loaded = new Set<string>(), offered = new Set<string>();
  const deliveries: { id: string; t: number }[] = [];
  let mainRequests = 0;
  for (const { t, request, response, status } of exchanges) {
    if (status < 200 || status >= 300) {
      // The endpoint refused the request and the model saw nothing of it:
      // the harness's retry is a request of its own, checked like any other.
      source.record(`${profile.harness}_provider_error`, { status, t });
      continue;
    }
    if (response === null || !Array.isArray(request.messages) || typeof request.model !== "string" ||
        !Array.isArray(response.choices) || response.choices.length !== 1) {
      throw new ExperimentFailure(Code.HarnessLogMissing, `${profile.harness} capture lacks a settled successful provider response`);
    }
    const choice = object(response.choices[0], profile.harness), message = object(choice.message, profile.harness);
    if (message.role !== "assistant" || !["stop", "tool_calls"].includes(choice.finish_reason)) {
      throw new ExperimentFailure(Code.HarnessLogMissing, `${profile.harness} provider response did not settle successfully`);
    }
    if (!carriesToolContent(request, message)) {
      source.record(`${profile.harness}_auxiliary_request`, { request, response, t });
      continue;
    }
    const present = requestInventory(profile, expected, request.tools);
    for (const name of present) loaded.add(name);
    if (profile.inventory === "loaded") {
      const listed = new Set(profile.offered?.(request.messages) ?? []);
      for (const name of listed) offered.add(name);
      if ([...listed].some((name) => !expected.has(name)) || [...expected.keys()].some((name) => !present.has(name) && !listed.has(name))) {
        throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} provider request does not offer exactly the server's tools for loading`);
      }
    }
    const resultIds = requestResults(walk, request.messages);
    for (const id of messageCalls(walk, message)) {
      if (id === null) continue;
      if (produced.has(id)) throw new ExperimentFailure(Code.CallIdUnresolved, `${profile.harness} provider responses repeat a native call`);
      if (!present.has(profile.toolName(source.spec.name, walk.calls.get(id)!.name))) {
        throw new ExperimentFailure(Code.InventoryMismatch, `${profile.harness} model called a server tool its request did not carry`);
      }
      produced.add(id);
    }
    for (const id of resultIds) {
      if (delivered.has(id)) continue;
      source.record("tool_result_delivered", { call_id: id, t });
      deliveries.push({ id, t });
      delivered.add(id);
    }
    mainRequests++;
    source.record(`${profile.harness}_provider_request`, { request, response, evidence_boundary: "captured-provider-request", t });
  }
  if (!mainRequests || produced.size !== walk.calls.size || delivered.size !== walk.calls.size) {
    throw new ExperimentFailure(Code.HarnessLogMissing, `${profile.harness} lacks complete model-call and result-delivery evidence`);
  }
  source.record(`${profile.harness}_inventory`, { model_bound_tools: [...loaded].sort(),
    ...(profile.inventory === "loaded" ? { offered_for_loading: [...offered].sort() } : {}), server_tools: expected.size, mode: profile.inventory });
  recordVerifiedDeliveries(source, profile.harness, walk.calls, deliveries, "captured-provider-request");
}
