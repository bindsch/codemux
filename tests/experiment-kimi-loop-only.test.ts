// Kimi 2.6.0 and newer write no `agent.message.appended` records, and a
// model with the `dynamically_loaded_tools` capability defers MCP tools
// behind `select_tools`. Both failed every Kimi experiment (live gate,
// 2026-12-24, Kimi 2.11.0; the same on 2.10.0).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KimiWireParser } from "../src/experiment-kimi-parser.js";
import { ExperimentFailureCode as Code } from "../src/experiment-records.js";

type Entry = Record<string, any>;
const LIVE = join(import.meta.dir, "fixtures/live");
const lines = (name: string): Entry[] =>
  readFileSync(join(LIVE, name), "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
const GATE_TOOL = { name: "bash", description: "Return the fixed experiment marker. No command is executed.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };

function gateParser() {
  const records: Entry[] = [];
  const parser = new KimiWireParser("gateEcho", () => new Set(["bash"]),
    (kind, fields) => records.push({ kind, ...fields }), () => [GATE_TOOL]);
  return { parser, byKind: (kind: string) => records.filter((record) => record.kind === kind) };
}

test("a Kimi 2.11.0 wire log without message records verifies from its loop events", () => {
  const { parser, byKind } = gateParser();
  const wire = lines("kimi-2.11.0-experiment-wire.jsonl");
  expect(wire.some((line) => line.type === "agent.message.appended")).toBe(false);
  for (const line of wire) parser.accept(line);
  parser.finish();
  expect(byKind("tool_inventory")).toHaveLength(1);
  expect(byKind("turn")).toHaveLength(2);
  expect(byKind("turn_usage")).toHaveLength(2);
  const delivered = byKind("model_tool_result");
  expect(delivered).toHaveLength(1);
  // The projection Kimi sends the model: the wall-time header from the
  // result's durationMs (285.157 ms), then the raw output.
  expect(delivered[0]!.content).toEqual([{ type: "text", text: "Wall time: 0.285 seconds\nCODEMUX-MCP-RESULT-8B73E209" }]);
  expect(delivered[0]!.wire_content).toEqual([{ type: "text", text: "CODEMUX-MCP-RESULT-8B73E209" }]);
  expect(delivered[0]!.source).toBe("loop_tool_result");
  const [call] = parser.calls;
  expect(call!.header).toBe("Wall time: 0.285 seconds\n");
  expect(parser.assistantFrames()).toEqual([
    { text: "", callIds: [call!.callId] },
    { text: "Wall time: 0.285 seconds\nCODEMUX-MCP-RESULT-8B73E209", callIds: [] },
  ]);
});

test("a deferred experiment server still fails the exact-inventory check", () => {
  // What Kimi 2.11.0 sent before the server entry said `deferred: false`:
  // the first request carried `select_tools` alone.
  const { parser } = gateParser();
  const wire = lines("kimi-2.11.0-deferred-wire.jsonl");
  const snapshot = wire.find((line) => line.type === "llm.tools_snapshot")!;
  expect(snapshot.tools.map((tool: Entry) => tool.name)).toEqual(["select_tools"]);
  let thrown: unknown;
  try { for (const line of wire) parser.accept(line); } catch (error) { thrown = error; }
  expect((thrown as { code?: string }).code).toBe(Code.InventoryMismatch);
});

const USAGE = { inputOther: 10, output: 2, inputCacheRead: 3, inputCacheCreation: 1 };
const QUALIFIED = "mcp__experiment__lookup";

/** The metadata line of Kimi 2.6.0 and newer; 2.5.2 and older wrote no `min_protocol_version`. */
const METADATA = { type: "metadata", protocol_version: "1.5", min_protocol_version: "1.5" };

function synthetic(metadata: Entry | null = METADATA) {
  const records: Entry[] = [];
  const parser = new KimiWireParser("experiment", () => new Set(["lookup"]),
    (kind, fields) => records.push({ kind, ...fields }), () => [{ name: "lookup", description: "test", inputSchema: {} }]);
  if (metadata !== null) parser.accept(metadata);
  parser.accept({ type: "llm.tools_snapshot", tools: [{ name: QUALIFIED, description: "test", parameters: {} }] });
  const accept = (event: Entry, time: number) => parser.accept({ type: "context.append_loop_event", event, time });
  const call = (extra: Entry = {}) => accept({ type: "tool.call", stepUuid: "step-1", uuid: "tool-1", toolCallId: "call-1",
    name: QUALIFIED, args: { query: "a" }, ...extra }, 1000);
  const result = (output: unknown = "answer") => accept({ type: "tool.result", parentUuid: "tool-1", toolCallId: "call-1",
    result: { output, durationMs: 5 } }, 1050);
  const end = () => accept({ type: "step.end", uuid: "step-1", messageId: "provider-1", usage: USAGE }, 1200);
  return { parser, accept, call, result, end, byKind: (kind: string) => records.filter((record) => record.kind === kind) };
}

function failure(run: () => void): { code?: string; message: string } {
  try { run(); } catch (error) { return error as { code?: string; message: string }; }
  throw new Error("expected a failure");
}

test("argsRaw must parse to the args Kimi recorded for a call it ran", () => {
  const f = synthetic();
  f.call({ argsRaw: '{"query":"b"}' });
  f.result();
  f.end();
  const thrown = failure(() => f.parser.finish());
  expect(thrown.code).toBe(Code.Protocol);
  expect(thrown.message).toContain("argsRaw does not match");
});

test("an argsRaw that is not a string is a protocol failure", () => {
  const f = synthetic();
  expect(failure(() => f.call({ argsRaw: { query: "a" } })).code).toBe(Code.Protocol);
});

test("a log without argsRaw (Kimi 2.6.0 through 2.9.1) verifies a call Kimi ran", () => {
  const f = synthetic();
  f.call();
  f.result();
  f.end();
  f.parser.finish();
  expect(f.byKind("model_tool_result")).toHaveLength(1);
  expect(f.parser.calls[0]!.nativeArguments).toBeUndefined();
});

test("a call Kimi rejected keeps its unparseable argsRaw for the stdout comparison", () => {
  const f = synthetic();
  f.accept({ type: "tool.call", stepUuid: "step-1", uuid: "tool-1", toolCallId: "call-1", name: QUALIFIED,
    args: {}, argsRaw: '{"query":"AAAA' }, 1000);
  f.accept({ type: "tool.result", parentUuid: "tool-1", toolCallId: "call-1",
    result: { output: `Invalid args for tool "${QUALIFIED}": unterminated string`, isError: true, durationMs: 1 } }, 1050);
  f.end();
  f.parser.finish();
  expect(f.parser.calls[0]!.harnessRejectedArgs).toBe(true);
  expect(f.parser.calls[0]!.nativeArguments).toBe('{"query":"AAAA');
  expect(f.byKind("native_arguments_malformed")).toHaveLength(1);
});

test("a malformed loop output is a protocol failure, not a delivery", () => {
  const f = synthetic();
  f.call({ argsRaw: '{"query":"a"}' });
  f.result([{ type: "text", text: 7 }]);
  f.end();
  expect(failure(() => f.parser.finish()).code).toBe(Code.Protocol);
});

test("one message record puts the whole log under the message rules", () => {
  // A log that holds any `agent.message.appended` is the 2.5.2 shape: every
  // completed step still owes its assistant message.
  const f = synthetic();
  f.call();
  f.result();
  f.end();
  f.parser.accept({ type: "agent.message.appended", message: { message: { role: "tool", toolCallId: "call-1",
    content: [{ type: "text", text: "answer" }] }, meta: { source: "tool" } } });
  const thrown = failure(() => f.parser.finish());
  expect(thrown.code).toBe(Code.HarnessLogMissing);
  expect(thrown.message).toContain("assistant message count");
});

// Kimi 2.5.2 and older repeated every message in a record of its own, so a
// log of theirs without one was cut off (review of 2026-12-28).
test.each([
  { type: "metadata", protocol_version: "1.4" }, { type: "metadata", protocol_version: "1.5" },
  { type: "metadata", protocol_version: "garbage" }, null,
  // Any string counted as the minimum (review of 2026-12-28, round 4).
  ...[["1.5", ""], ["1.5", "garbage"], ["1.5", "1.6"], ["1.4", "1.4"], ["1.5x", "1.5"], ["1.5", 1.5], ["1.5", 1]]
    .map(([protocol, minimum]) => ({ type: "metadata", protocol_version: protocol, min_protocol_version: minimum })),
])("an older or unstated log (%j) without message records is no evidence", (metadata) => {
  const f = synthetic(metadata as Entry | null);
  f.call({ argsRaw: '{"query":"a"}' });
  f.result();
  f.end();
  const thrown = failure(() => f.parser.finish());
  expect(thrown.code).toBe(Code.HarnessLogMissing);
  expect(thrown.message).toContain("holds no message record");
  expect(f.byKind("model_tool_result")).toEqual([]);
});

test("a later protocol with its minimum is accepted without message records", () => {
  const f = synthetic({ type: "metadata", protocol_version: "1.10", min_protocol_version: "1.5" });
  f.call({ argsRaw: '{"query":"a"}' });
  f.result();
  f.end();
  f.parser.finish();
  expect(f.parser.calls).toHaveLength(1);
});
