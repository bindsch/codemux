import { describe, expect, test } from "bun:test";
import { verifyChatExperimentEvidence, type ChatExperimentSource } from "../src/experiment-chat-content.js";
import { DROID_EXPERIMENT_PROFILE, droidDeferredTools } from "../src/droid-experiment-run.js";
import { OPENHANDS_EXPERIMENT_PROFILE, openhandsRebuiltParameters, openhandsResultContent } from "../src/openhands-experiment-run.js";
import { responseCalls, settledChatResponse, type CapturedExchange } from "../src/experiment-meter-capture.js";
import type { JsonObject } from "../src/experiment-server.js";

const SCHEMA = { type: "object", properties: { command: { type: "string", enum: ["gate", "other"], description: "The command." } }, required: ["command"] };
const TOOL = { name: "bash", description: "Return the marker.", inputSchema: SCHEMA };
const MARKER = "MARKER-1";

function source(calls: JsonObject[] = [{ call_id: "c1", name: "bash", input: { command: "gate" }, result: { content: [{ type: "text", text: MARKER }] } }]) {
  const records: Array<{ kind: string; fields: JsonObject }> = [];
  const value = { spec: { name: "probe" }, calls, toolDefinitions: [TOOL], record: (kind: string, fields: JsonObject) => { records.push({ kind, fields }); } };
  return { source: value as unknown as ChatExperimentSource, records };
}
const assistant = (calls: Array<[string, string, JsonObject]>, content = ""): JsonObject => ({ role: "assistant", content,
  ...(calls.length ? { tool_calls: calls.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })) } : {}) });
const exchange = (tools: JsonObject[], messages: JsonObject[], message: JsonObject, status = 200): CapturedExchange => ({ t: 1, status,
  request: { model: "m", tools, messages },
  response: status === 200 ? { id: "r", model: "m", choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] } : null });

const SEARCH = { type: "function", function: { name: "ToolSearch", description: "Load tools.", parameters: { type: "object" } } };
const DROID_TOOL = { type: "function", function: { name: "probe___bash", description: TOOL.description, parameters: SCHEMA } };
const reminder = (names: string[]): JsonObject => ({ role: "user", content: [{ type: "text", text: `<system-reminder>\nDeferred tools:\n${names.join("\n")}\n</system-reminder>` }] });

function droidRun(): CapturedExchange[] {
  const user = { role: "user", content: "call it" };
  const load = assistant([["s1", "ToolSearch", { query: "select:probe___bash" }]]);
  const loaded = { role: "tool", tool_call_id: "s1", content: "Loaded 1 tool(s): probe___bash" };
  const call = assistant([["c1", "probe___bash", { command: "gate" }]]);
  const result = { role: "tool", tool_call_id: "c1", content: MARKER };
  return [
    exchange([SEARCH], [reminder(["probe___bash"]), user], load),
    exchange([SEARCH, DROID_TOOL], [reminder([]), user, load, loaded], call),
    exchange([SEARCH, DROID_TOOL], [reminder([]), user, load, loaded, call, result], assistant([], MARKER)),
  ];
}

describe("droid captured evidence", () => {
  test("a loaded tool, its call and its unchanged result verify", () => {
    const { source: value, records } = source();
    verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, value, droidRun());
    expect(records.filter((record) => record.kind === "droid_provider_request")).toHaveLength(3);
    expect(records.find((record) => record.kind === "droid_inventory")?.fields).toMatchObject({
      model_bound_tools: ["probe___bash"], offered_for_loading: ["probe___bash"], mode: "loaded" });
    expect(records.some((record) => record.kind === "result_comparison" && record.fields.equal === true)).toBe(true);
  });

  test("a run that never loads the tool verifies only when the request offers it", () => {
    const { source: value, records } = source([]);
    verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, value, [exchange([SEARCH], [reminder(["probe___bash"]), { role: "user", content: "hi" }], assistant([], "OK"))]);
    expect(records.find((record) => record.kind === "droid_inventory")?.fields.offered_for_loading).toEqual(["probe___bash"]);
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source([]).source,
      [exchange([SEARCH], [{ role: "user", content: "hi" }], assistant([], "OK"))])).toThrow("does not offer exactly the server's tools");
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source([]).source,
      [exchange([SEARCH], [reminder(["probe___bash", "other___tool"]), { role: "user", content: "hi" }], assistant([], "OK"))])).toThrow("does not offer exactly");
  });

  test("a changed schema, a foreign tool, a changed result and a changed argument each fail", () => {
    const changed = droidRun();
    (changed[1]!.request.tools as JsonObject[])[1] = { type: "function", function: { ...DROID_TOOL.function, parameters: { type: "object" } } };
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, changed)).toThrow("inventory or input schema changed");
    const foreign = droidRun();
    (foreign[0]!.request.tools as JsonObject[]).push({ type: "function", function: { name: "Execute", description: "", parameters: {} } });
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, foreign)).toThrow("inventory or input schema changed for Execute");
    const result = droidRun();
    (result[2]!.request.messages as JsonObject[])[5] = { role: "tool", tool_call_id: "c1", content: `${MARKER} ` };
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, result)).toThrow("tool result text changed");
    const argument = source([{ call_id: "c1", name: "bash", input: { command: "other" }, result: { content: [{ type: "text", text: MARKER }] } }]);
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, argument.source, droidRun())).toThrow("arguments differ from the relay");
  });

  test("a request the endpoint refused is recorded and skipped; an unsettled success fails", () => {
    const { source: value, records } = source();
    const run = droidRun();
    verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, value, [exchange([SEARCH], [], assistant([]), 429), ...run]);
    expect(records.find((record) => record.kind === "droid_provider_error")?.fields.status).toBe(429);
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, [{ ...run[0]!, response: null }, ...run.slice(1)]))
      .toThrow("lacks a settled successful provider response");
  });

  test("a relay call the model never asked for, or a result never delivered, fails", () => {
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, droidRun().slice(0, 1))).toThrow("lacks complete model-call and result-delivery evidence");
    expect(() => verifyChatExperimentEvidence(DROID_EXPERIMENT_PROFILE, source().source, droidRun().slice(0, 2))).toThrow("lacks complete model-call and result-delivery evidence");
  });

  test("the deferred list is read from user reminders only", () => {
    expect(droidDeferredTools([reminder(["a___b", "c___d"]), { role: "assistant", content: "Deferred tools:\nx\n</system-reminder>" }])).toEqual(["a___b", "c___d"]);
    expect(droidDeferredTools([{ role: "user", content: "no list" }])).toEqual([]);
  });
});

describe("openhands captured evidence", () => {
  const tool = { type: "function", function: { name: "bash", description: TOOL.description, parameters: openhandsRebuiltParameters(SCHEMA) } };
  const call = assistant([["c1", "bash", { security_risk: "LOW", summary: "Run gate", command: "gate" }]]);
  const run = (content: string): CapturedExchange[] => [
    exchange([tool], [{ role: "user", content: "call it" }], call),
    exchange([tool], [{ role: "user", content: "call it" }, call, { role: "tool", tool_call_id: "c1", name: "bash", content }], assistant([], MARKER)),
  ];

  test("the rebuilt schema, the added arguments and the headed result verify", () => {
    const { source: value, records } = source();
    verifyChatExperimentEvidence(OPENHANDS_EXPERIMENT_PROFILE, value, run(openhandsResultContent("bash", MARKER)));
    expect(records.find((record) => record.kind === "openhands_inventory")?.fields).toMatchObject({ model_bound_tools: ["bash"], mode: "all" });
  });

  test("the server's own schema, a missing tool and an unheaded result each fail", () => {
    const original = run(openhandsResultContent("bash", MARKER));
    original[0]!.request.tools = [{ type: "function", function: { name: "bash", description: TOOL.description, parameters: SCHEMA } }];
    expect(() => verifyChatExperimentEvidence(OPENHANDS_EXPERIMENT_PROFILE, source().source, original)).toThrow("inventory or input schema changed");
    const missing = run(openhandsResultContent("bash", MARKER));
    missing[0]!.request.tools = [{ type: "function", function: { name: "finish", description: "", parameters: {} } }];
    expect(() => verifyChatExperimentEvidence(OPENHANDS_EXPERIMENT_PROFILE, source().source, missing)).toThrow("lacks a server tool");
    expect(() => verifyChatExperimentEvidence(OPENHANDS_EXPERIMENT_PROFILE, source().source, run(MARKER))).toThrow("tool result text changed");
  });
});

describe("captured responses", () => {
  test("a streamed response folds into one message with its tool calls", () => {
    const events = [
      { id: "r1", model: "m", choices: [{ delta: { role: "assistant", content: "He" } }] },
      { choices: [{ delta: { content: "llo", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ba", arguments: "{\"comm" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "sh", arguments: "and\":\"gate\"}" } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { total_tokens: 3 } },
    ];
    const settled = settledChatResponse(`${events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`, "text/event-stream");
    expect(settled).toEqual({ id: "r1", model: "m", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "Hello",
      tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\":\"gate\"}" } }] } }] });
    expect(responseCalls(settled)).toEqual([{ id: "c1", name: "bash", input: { command: "gate" } }]);
  });

  test("a plain body is returned as parsed; a broken stream and a non-object are null", () => {
    expect(settledChatResponse("{\"choices\":[]}", "application/json")).toEqual({ choices: [] });
    expect(settledChatResponse("data: {broken", "text/event-stream")).toBeNull();
    expect(settledChatResponse("[1]", "application/json")).toBeNull();
    expect(settledChatResponse("data: [DONE]\n", "text/event-stream")).toBeNull();
  });
});
