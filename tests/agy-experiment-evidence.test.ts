import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { AGY_ERROR_HEADER, agyExperimentResultText, agyExperimentToolName, assertAgyExperimentResult, parseAgyModelRequest,
  protobufFields, readAgyModelRequests, verifyAgyExperimentEvidence, type AgyEvidenceRelay } from "../src/agy-experiment-evidence.js";
import type { ExperimentRelayCall } from "../src/experiment-relay.js";
import { AGY_BUILTINS, agyDeclared, agyModelRequestBytes, writeAgyConversation, type SyntheticCall, type SyntheticTool } from "./helpers/agy-conversation.js";

const parent = join(process.cwd(), "scratch", "fix", "agy-experiment-evidence");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const bash = { name: "bash", description: "Return the marker.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
const strict = { name: "strict-tool", inputSchema: { type: "object", properties: { n: { type: "number" } }, additionalProperties: true } };

function relayWith(calls: ExperimentRelayCall[], definitions: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }> = [bash, strict]) {
  const records: Array<{ kind: string; fields: Record<string, unknown> }> = [];
  const relay: AgyEvidenceRelay = { spec: { name: "lab" }, calls, toolDefinitions: definitions,
    record: (kind, fields) => { records.push({ kind, fields }); } };
  return { relay, records };
}
const call = (index: number, name: string, input: unknown, text: string, isError = false): ExperimentRelayCall => ({
  relay_index: index, call_id: `conv:${index * 2 + 2}`, name, input,
  result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } });
const stepOf = (entry: ExperimentRelayCall) => entry.relay_index * 2 + 2;
const declared = (extra: SyntheticTool[] = []) => [...AGY_BUILTINS, agyDeclared("lab", bash), agyDeclared("lab", strict), ...extra];
const native = (index: number, name: string, args: unknown, result?: string, isError = false): SyntheticCall => ({
  id: `call_${index}`, name: agyExperimentToolName("lab", name), arguments: args, step: index * 2 + 2, result, isError });
const requestsOf = (tools: SyntheticTool[], calls: SyntheticCall[]) => [parseAgyModelRequest(1, agyModelRequestBytes(tools, calls))];
const codeOf = (run: () => unknown): string => { try { run(); return "none"; } catch (error) { return (error as { code?: string }).code ?? String(error); } };

describe("agy conversation evidence", () => {
  test("a verified run: inventory, arguments without toolSummary, results, the error header", () => {
    const calls = [call(0, "bash", { command: "marker" }, "MARK\nline two  \n"), call(1, "strict-tool", { n: 2 }, "boom", true)];
    const { relay, records } = relayWith(calls);
    const verified = verifyAgyExperimentEvidence(relay, requestsOf(declared(), [
      native(0, "bash", { command: "marker", toolSummary: "Run marker" }, "MARK\nline two  \n"),
      native(1, "strict-tool", { n: 2, toolSummary: "Fail" }, `${AGY_ERROR_HEADER}boom`, true),
    ]), stepOf);
    expect(verified.map((entry) => [entry.nativeId, entry.output])).toEqual([["call_0", "MARK\nline two  \n"], ["call_1", `${AGY_ERROR_HEADER}boom`]]);
    expect(typeof records.find((record) => record.kind === "harness_top_level_tools")!.fields.t).toBe("number");
    const tools = records.find((record) => record.kind === "harness_top_level_tools")!.fields.tools as Record<string, string>;
    expect(tools.manage_task).toBe("builtin");
    expect(tools.mcp_lab_bash).toBe("experiment");
    const comparison = records.find((record) => record.kind === "inventory_comparison")!.fields;
    expect(comparison.harness_schema).toBe("agy-tool-summary");
    // A schema that sets additionalProperties itself is not closed by agy.
    expect((comparison.declarations as Array<{ name: string; added: Record<string, unknown> }>).map((entry) => [entry.name, entry.added.additionalProperties]))
      .toEqual([["mcp_lab_bash", false], ["mcp_lab_strict-tool", undefined]]);
  });

  test.each([
    ["a lazy server: call_mcp_tool in place of declarations", [...AGY_BUILTINS, { name: "call_mcp_tool", schema: {} }], "inventory_mismatch"],
    ["a missing experiment tool", [...AGY_BUILTINS, agyDeclared("lab", bash)], "inventory_mismatch"],
    ["an MCP tool the relay does not serve", declared([{ name: "mcp_other_x", schema: {} }]), "inventory_mismatch"],
    ["a description with its trailing newline removed", [...AGY_BUILTINS, agyDeclared("lab", bash), { ...agyDeclared("lab", strict), description: "This is a tool from the lab MCP server." }], "inventory_mismatch"],
    ["a rewritten description", [...AGY_BUILTINS, { ...agyDeclared("lab", bash), description: "Other." }, agyDeclared("lab", strict)], "inventory_mismatch"],
    ["a schema without toolSummary", [...AGY_BUILTINS, { ...agyDeclared("lab", bash), schema: bash.inputSchema }, agyDeclared("lab", strict)], "inventory_mismatch"],
    ["an optional toolSummary", [...AGY_BUILTINS, { ...agyDeclared("lab", bash), schema: { ...(agyDeclared("lab", bash).schema as object), required: ["command"] } }, agyDeclared("lab", strict)], "inventory_mismatch"],
    ["a changed property type", [...AGY_BUILTINS, { ...agyDeclared("lab", bash), schema: { ...(agyDeclared("lab", bash).schema as object), properties: { command: { type: "number" }, toolSummary: { type: "string" } } } }, agyDeclared("lab", strict)], "inventory_mismatch"],
    ["additionalProperties changed from true to false", [...AGY_BUILTINS, agyDeclared("lab", bash), agyDeclared("lab", strict, true)], "inventory_mismatch"],
    ["a schema that is not JSON", [...AGY_BUILTINS, { ...agyDeclared("lab", bash), schema: "{" }, agyDeclared("lab", strict)], "protocol"],
  ])("%s fails", (_label, tools, code) => {
    const { relay } = relayWith([]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(tools as SyntheticTool[], []), stepOf))).toBe(code);
  });

  test.each(["search_web", "run_command", "read_file"])("a declared built-in outside the experiment agent's residue fails: %s", (name) => {
    const { relay } = relayWith([]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared([{ name, schema: {} }]), []), stepOf))).toBe("inventory_mismatch");
  });

  test("a request that carries calls without declarations, and a built-in call the stream did not show refused", () => {
    const { relay } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    const good = native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK");
    const declaredOnly = parseAgyModelRequest(1, agyModelRequestBytes(declared(), []));
    const bare = parseAgyModelRequest(2, agyModelRequestBytes([], [good]));
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [declaredOnly, bare], stepOf))).toBe("inventory_mismatch");
    const builtin = { id: "call_b", name: "manage_task", arguments: {}, step: 8, result: "ok" };
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, builtin]), stepOf))).toBe("unknown_tool");
    const refusal = { id: "call_b", name: "manage_task", arguments: {}, step: 8, result: `${AGY_ERROR_HEADER}refused`, isError: true };
    const denied = (step: number, name: string, error = "refused") => new Map([[step, { name, error }]]);
    expect(verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, refusal]), stepOf, denied(8, "manage_task"))).toHaveLength(1);
    // The step, the name, and the recorded refusal must all match.
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, refusal]), stepOf, denied(8, "read_file")))).toBe("unknown_tool");
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, refusal]), stepOf, denied(6, "manage_task")))).toBe("unknown_tool");
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, refusal]), stepOf, denied(8, "manage_task", "other text")))).toBe("unknown_tool");
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, builtin]), stepOf, denied(8, "manage_task")))).toBe("unknown_tool");
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good, { ...refusal, isError: false }]), stepOf, denied(8, "manage_task")))).toBe("unknown_tool");
  });

  test("a tool result that no experiment call or refusal explains fails, and so does one without a step", () => {
    const { relay } = relayWith([]);
    const stray = { id: "call_s", name: "mcp_lab_bash", arguments: { command: "x", toolSummary: "x" }, step: 4, result: "INJECTED" };
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [stray]), stepOf))).toBe("unknown_tool");
    const request = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [stray]));
    request.results[0]!.stepIndex = undefined;
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [request], stepOf))).toBe("protocol");
  });

  test("a result in a request that precedes its call is refused", () => {
    const { relay } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    const good = native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK");
    const resultOnly = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [good]));
    resultOnly.calls = [];
    const callLater = parseAgyModelRequest(2, agyModelRequestBytes(declared(), [{ ...good, result: undefined }]));
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [resultOnly, callLater], stepOf))).toBe("protocol");
  });

  test("order inside one request, a second result for a step, and a refusal missing from the record", () => {
    const { relay } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    const good = native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK");
    const swapped = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [good]));
    [swapped.calls[0]!.position, swapped.results[0]!.position] = [swapped.results[0]!.position, swapped.calls[0]!.position];
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [swapped], stepOf))).toBe("protocol");
    const doubled = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [good]));
    doubled.results.push({ ...doubled.results[0]!, prompt: "ALTERED" });
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [doubled], stepOf))).toBe("protocol");
    const missing = new Map([[8, { name: "read_file", error: "refused" }]]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [good]), stepOf, missing))).toBe("harness_log_missing");
  });

  test("a call ID listed twice in a request, and one call ID answered at two steps", () => {
    const { relay } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    const good = native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK");
    const twice = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [good]));
    twice.calls.push({ ...twice.calls[0]! });
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [twice], stepOf))).toBe("protocol");
    const reused = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [good]));
    reused.results.push({ ...reused.results[0]!, stepIndex: 2 + 6, prompt: "second", position: 99 });
    const denied = new Map([[8, { name: "bash", error: "x" }]]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [reused], stepOf, denied))).toBe("protocol");
  });

  test("resource reads: found by step, of this server only, and every expected step present", () => {
    const { relay } = relayWith([]);
    const read = { id: "call_r", name: "list_resources", arguments: { ServerName: "lab" }, step: 4, result: "none" };
    const found: Array<{ step: number; name: string; output: string }> = [];
    const unnamed = () => new Map([[4, { name: "", parameters: {} }]]);
    expect(verifyAgyExperimentEvidence(relay, requestsOf(declared(), [read]), stepOf, new Map(), { steps: unnamed(), found: found as never })).toEqual([]);
    expect(found).toEqual([expect.objectContaining({ step: 4, nativeId: "call_r", name: "list_resources", output: "none", input: { ServerName: "lab" } })]);
    const steps = unnamed();
    for (const other of [{ ...read, arguments: { ServerName: "other" } }, { ...read, name: "manage_task" }, { ...read, name: "mcp_lab_bash" }]) {
      expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [other]), stepOf, new Map(), { steps, found: [] }))).not.toBe("none");
    }
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), []), stepOf, new Map(), { steps, found: [] }))).toBe("unknown_tool");
    // Without the stream step, the same recorded call is unexplained.
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), [read]), stepOf))).toBe("unknown_tool");
  });

  test("a singular protobuf field that occurs twice is refused", () => {
    const once = agyModelRequestBytes(declared(), []);
    expect(() => parseAgyModelRequest(1, once)).not.toThrow();
    // Two chat-metadata fields: a conforming decoder would read the second.
    expect(() => parseAgyModelRequest(1, Buffer.concat([once, once]))).toThrow("repeated or mistyped");
  });

  test("the first request that carries a result is its delivery; a later compacted copy does not fail the run", () => {
    const { relay } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    const first = parseAgyModelRequest(1, agyModelRequestBytes(declared(), [native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK")]));
    const later = parseAgyModelRequest(2, agyModelRequestBytes(declared(), [native(0, "bash", { command: "marker", toolSummary: "x" }, "[compacted]")]));
    expect(verifyAgyExperimentEvidence(relay, [first, later], stepOf)[0]!.output).toBe("MARK");
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, [later, first], stepOf))).toBe("result_changed");
  });

  test("no request with declarations, and a tool that declares toolSummary itself", () => {
    expect(codeOf(() => verifyAgyExperimentEvidence(relayWith([]).relay, [], stepOf))).toBe("harness_log_missing");
    const own = { name: "own", inputSchema: { type: "object", properties: { toolSummary: { type: "string" } } } };
    const { relay } = relayWith([], [own]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf([agyDeclared("lab", own)], []), stepOf))).toBe("inventory_mismatch");
  });

  test.each([
    ["a changed result", [native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK ")], "result_changed"],
    ["an error flag the server did not set", [native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK", true)], "result_changed"],
    ["other arguments than the server received", [native(0, "bash", { command: "other", toolSummary: "x" }, "MARK")], "protocol"],
    ["a call without its toolSummary", [native(0, "bash", { command: "marker" }, "MARK")], "protocol"],
    ["a toolSummary that is not a string", [native(0, "bash", { command: "marker", toolSummary: 7 }, "MARK")], "protocol"],
    ["a result no later model request carries", [native(0, "bash", { command: "marker", toolSummary: "x" })], "harness_log_missing"],
    ["another tool under the call", [{ ...native(0, "strict-tool", { command: "marker", toolSummary: "x" }, "MARK") }], "protocol"],
    ["an MCP call the relay never served", [native(0, "bash", { command: "marker", toolSummary: "x" }, "MARK"), native(1, "bash", { command: "marker", toolSummary: "x" }, "MARK")], "unknown_tool"],
    ["arguments that are not an object", [native(0, "bash", "[]", "MARK")], "protocol"],
  ])("%s fails", (_label, calls, code) => {
    const { relay, records } = relayWith([call(0, "bash", { command: "marker" }, "MARK")]);
    expect(codeOf(() => verifyAgyExperimentEvidence(relay, requestsOf(declared(), calls), stepOf))).toBe(code);
    if (code === "result_changed") expect(records.some((record) => record.kind === "result_comparison" && record.fields.equal === false)).toBe(true);
  });

  test("the database reader returns each gen_metadata row, and refuses a file that is not one", () => {
    const path = join(root, "conversation.db");
    writeAgyConversation(path, [agyModelRequestBytes([], []), agyModelRequestBytes(declared(), [native(0, "bash", { command: "m" }, "R")])]);
    const requests = readAgyModelRequests(path);
    expect(requests.map((request) => [request.index, request.tools.length, request.calls.length, request.results.length, request.responseModel]))
      .toEqual([[0, 0, 0, 0, "gemini-4-hydrogen"], [1, 5, 1, 1, "gemini-4-hydrogen"]]);
    expect(requests[1]!.results[0]).toMatchObject({ toolCallId: "call_0", prompt: "R", isError: false, stepIndex: 2 });
    expect(requests[1]!.calls[0]!.position).toBeLessThan(requests[1]!.results[0]!.position!);
    // A row that parses but lacks its chat metadata is unreadable evidence.
    const hollow = join(root, "hollow.db");
    writeAgyConversation(hollow, [Buffer.from([0x12, 0x01, 0x41])]);
    expect(codeOf(() => readAgyModelRequests(hollow))).toBe("harness_log_missing");
    // A row without data is a request this check cannot see: fail closed.
    const holed = join(root, "holed.db");
    writeAgyConversation(holed, [agyModelRequestBytes([], [])]);
    const database = new Database(holed);
    database.run("INSERT INTO gen_metadata (idx, data, size) VALUES (9, NULL, 0)");
    database.close();
    expect(codeOf(() => readAgyModelRequests(holed))).toBe("harness_log_missing");
    const bad = join(root, "not-a-database.db");
    writeFileSync(bad, "plain text");
    expect(codeOf(() => readAgyModelRequests(bad))).toBe("harness_log_missing");
    expect(codeOf(() => readAgyModelRequests(join(root, "absent.db")))).toBe("harness_log_missing");
  });

  test("protobuf fields: wire types, and truncation is an error", () => {
    const fields = protobufFields(Buffer.from([0x08, 0x96, 0x01, 0x12, 0x02, 0x68, 0x69, 0x1d, 1, 2, 3, 4]));
    expect(fields.map((field) => [field.number, field.wire])).toEqual([[1, 0], [2, 2], [3, 5]]);
    expect(fields[0]!.value).toBe(150n);
    for (const bytes of [[0x12, 0x05, 0x68], [0x08], [0x0b], [0x00, 0x01], [0x19, 1, 2]]) {
      expect(() => protobufFields(Buffer.from(bytes))).toThrow();
    }
  });

  test("result text and the shapes agy can pass through", () => {
    expect(agyExperimentResultText({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("a\nb");
    expect(agyExperimentResultText({ content: [{ type: "text", text: "a" }], isError: true })).toBe(`${AGY_ERROR_HEADER}a`);
    expect(() => assertAgyExperimentResult({ content: [{ type: "text", text: "a" }] })).not.toThrow();
    for (const content of [[], [{ type: "text", text: "" }], [{ type: "image", data: "x", mimeType: "image/png" }],
      [{ type: "text", text: "a", annotations: {} }], [{ type: "text" }]]) {
      expect(codeOf(() => assertAgyExperimentResult({ content }))).toBe("unsupported_result");
    }
  });
});
