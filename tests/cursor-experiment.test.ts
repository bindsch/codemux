import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertCursorExperimentResult, CURSOR_EXPERIMENT_BOUNDARY, cursorMcpCallEvent, cursorToolKind, verifyCursorExperimentEvidence } from "../src/cursor-experiment-content.js";
import { CursorExperimentRun, cursorExperimentCliConfig, cursorExperimentMcpJson, cursorExperimentResult, type CursorExperimentRelay } from "../src/cursor-experiment-run.js";
import { cursorRunArgs } from "../src/cursor-run-command.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, type ExperimentSpec } from "../src/experiment-mcp.js";
import { experimentFailure } from "../src/experiment-records.js";
import type { ExperimentRelayCall } from "../src/experiment-relay.js";
import type { JsonObject } from "../src/experiment-server.js";
import { featureFloor } from "../src/harness-contracts.js";
import { MAX_CAPTURE_BYTES } from "../src/process-runner.js";

const MARKER = "CODEMUX-MCP-RESULT-8B73E209";
const ID = "call-3819ecef-composer_call_katJybQE\nfc_9bc440c7_0";

/** One event in the shape cursor-agent 2026.12.10 printed live on 2026-12-13. */
function toolEvent(subtype: "started" | "completed", options: { id?: string; server?: string; tool?: string; input?: JsonObject;
  result?: JsonObject; kind?: string } = {}): string {
  const id = options.id ?? ID, server = options.server ?? "experiment", tool = options.tool ?? "bash";
  const body: JsonObject = { args: { name: `${server}-${tool}`, args: options.input ?? { command: "marker" }, toolCallId: id,
    providerIdentifier: server, toolName: tool, smartModeApprovalOnly: false, skipApproval: false, serverIdentifier: server },
    description: "Run the marker command." };
  if (subtype === "completed") body.result = options.result ?? { success: { content: [{ text: { text: MARKER } }], isError: false, systemReminders: [] } };
  return JSON.stringify({ type: "tool_call", subtype, call_id: id,
    tool_call: { [options.kind ?? "mcpToolCall"]: body, hookAdditionalContexts: [], toolCallId: id, startedAtMs: "1797126046594" },
    model_call_id: "11db1b53", session_id: "s1", timestamp_ms: 1797126046594 }) + "\n";
}
const RESULT_LINE = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: MARKER, session_id: "s1" }) + "\n";
const happy = (): string => toolEvent("started") + toolEvent("completed") + RESULT_LINE;

function relayCall(overrides: Partial<ExperimentRelayCall> = {}): ExperimentRelayCall {
  return { relay_index: 0, call_id: ID, name: "bash", input: { command: "marker" },
    result: { content: [{ type: "text", text: MARKER }] }, ...overrides };
}
function source(calls: ExperimentRelayCall[] = [relayCall()]) {
  const records: Array<{ kind: string } & JsonObject> = [];
  return { spec: { name: "experiment" }, calls, records, record: ((kind: string, fields: JsonObject) => { records.push({ kind, ...fields }); }) as never };
}

describe("Cursor experiment stream reading", () => {
  test("the kind is the one ToolCall key beside the bookkeeping keys", () => {
    expect(cursorToolKind(JSON.parse(toolEvent("started")))).toBe("mcpToolCall");
    expect(cursorToolKind(JSON.parse(toolEvent("started", { kind: "shellToolCall" })))).toBe("shellToolCall");
    expect(cursorToolKind({ type: "tool_call", tool_call: { toolCallId: "x" } })).toBeUndefined();
  });
  test("started and completed events give the server, the tool, the arguments and the result text", () => {
    expect(cursorMcpCallEvent(JSON.parse(toolEvent("started")))).toEqual({ id: ID, phase: "started", server: "experiment", tool: "bash",
      input: { command: "marker" }, text: null, isError: false });
    expect(cursorMcpCallEvent(JSON.parse(toolEvent("completed")))).toMatchObject({ phase: "completed", text: MARKER, isError: false });
    expect(cursorMcpCallEvent(JSON.parse(toolEvent("completed", { result: { error: { error: "MCP error -32001: Request timed out" } } })))?.text).toBeNull();
    expect(cursorMcpCallEvent(JSON.parse(toolEvent("completed", { result: { rejected: { reason: "User rejected MCP: cursor-GetDynamicTools" } } })))?.text).toBeNull();
    expect(cursorMcpCallEvent(JSON.parse(toolEvent("started", { kind: "shellToolCall" })))).toBeUndefined();
    expect(cursorMcpCallEvent({ type: "assistant" })).toBeUndefined();
  });
  test("an MCP event without a call id is refused", () => {
    const event = JSON.parse(toolEvent("started")); delete event.call_id;
    expect(() => cursorMcpCallEvent(event)).toThrow("lacks a call id");
  });
  test("only plain text results without an error flag can be verified", () => {
    assertCursorExperimentResult({ content: [{ type: "text", text: "a" }] });
    expect(() => assertCursorExperimentResult({ content: [{ type: "image", data: "x" }] })).toThrow("plain text");
    expect(() => assertCursorExperimentResult({ content: [{ type: "text", text: "a", annotations: {} }] })).toThrow("plain text");
    expect(() => assertCursorExperimentResult({ content: [] })).toThrow("plain text");
    expect(() => assertCursorExperimentResult({ content: [{ type: "text", text: "a" }], isError: true })).toThrow("isError");
  });
});

describe("Cursor experiment evidence", () => {
  test("a call whose two events match the relay is recorded as one delivery at the client boundary", () => {
    const s = source();
    verifyCursorExperimentEvidence(s, happy(), new Map([[ID, 12.5]]));
    expect(s.records).toEqual([
      { kind: "model_tool_result", call_id: ID, content: [{ type: "text", text: MARKER }], output: MARKER, is_error: false,
        evidence_boundary: CURSOR_EXPERIMENT_BOUNDARY, t: 12.5 },
      { kind: "result_comparison", call_id: ID, equal: true, harness: "cursor", t: 12.5 },
    ]);
  });
  const refusals: Array<[string, string, string]> = [
    ["a truncated capture", happy().slice(0, -1), "truncated"],
    ["a capture without a result line", toolEvent("started") + toolEvent("completed"), "no result line"],
    ["a failed result line", toolEvent("started") + toolEvent("completed") + JSON.stringify({ type: "result", subtype: "error", is_error: true }) + "\n", "did not succeed"],
    ["a result line without is_error", toolEvent("started") + toolEvent("completed") + JSON.stringify({ type: "result", subtype: "success" }) + "\n", "did not succeed"],
    ["an event after the result line", happy() + toolEvent("started", { id: "late" }), "after its result line"],
    ["a line that is not JSON", "not json\n" + happy(), "not JSON"],
    ["a built-in tool", toolEvent("started", { kind: "shellToolCall" }) + happy(), "outside the experiment server: shellToolCall"],
    ["changed result text", toolEvent("started") + toolEvent("completed", { result: { success: { content: [{ text: { text: "other" } }], isError: false } } }) + RESULT_LINE, "differs from the server's"],
    ["a result the client flags as an error", toolEvent("started") + toolEvent("completed", { result: { success: { content: [{ text: { text: MARKER } }], isError: true } } }) + RESULT_LINE, "differs from the server's"],
    ["changed arguments", toolEvent("started", { input: { command: "other" } }) + toolEvent("completed") + RESULT_LINE, "differs from the relay call"],
    ["a completion without a start", toolEvent("completed") + RESULT_LINE, "no single start"],
    ["a start that never completes", toolEvent("started") + RESULT_LINE, "never completed"],
    ["a second start of one call", toolEvent("started") + toolEvent("started") + toolEvent("completed") + RESULT_LINE, "twice"],
    ["a relay call with no completed event", RESULT_LINE, "no completed Cursor tool event"],
    ["a result for a call the server never received", happy().replace(RESULT_LINE, "") + toolEvent("started", { id: "ghost" }) + toolEvent("completed", { id: "ghost" }) + RESULT_LINE, "never received"],
    ["another server's successful call", happy().replace(RESULT_LINE, "") + toolEvent("started", { id: "o", server: "other" }) + toolEvent("completed", { id: "o", server: "other" }) + RESULT_LINE, "never received"],
  ];
  test.each(refusals)("%s fails the run and records no delivery", (_name, stdout, message) => {
    const s = source();
    expect(() => verifyCursorExperimentEvidence(s, stdout)).toThrow(message);
    expect(s.records.filter((record) => record.kind === "model_tool_result" || record.kind === "result_comparison")).toEqual([]);
  });
  test("a call the client refused itself is recorded and is no delivery", () => {
    const s = source();
    const refused = toolEvent("started", { id: "r1", tool: "GetMcpTools", input: { server: "experiment" } }) +
      toolEvent("completed", { id: "r1", tool: "GetMcpTools", input: { server: "experiment" }, result: { error: { error: "Tool experiment-GetMcpTools was not found." } } }) +
      toolEvent("started", { id: "r2", server: "cursor", tool: "GetDynamicTools", input: {} }) +
      toolEvent("completed", { id: "r2", server: "cursor", tool: "GetDynamicTools", input: {}, result: { rejected: { reason: "User rejected MCP: cursor-GetDynamicTools" } } });
    verifyCursorExperimentEvidence(s, refused + happy());
    expect(s.records.map((record) => record.kind)).toEqual(["cursor_client_refused_call", "cursor_client_refused_call", "model_tool_result", "result_comparison"]);
    expect(s.records[1]).toMatchObject({ call_id: "r2", server: "cursor", tool: "GetDynamicTools" });
  });
  test("an incomplete or repeated relay call is refused", () => {
    expect(() => verifyCursorExperimentEvidence(source([relayCall({ call_id: undefined })]), happy())).toThrow("incomplete or repeated");
    expect(() => verifyCursorExperimentEvidence(source([relayCall(), relayCall({ relay_index: 1 })]), happy())).toThrow("incomplete or repeated");
    expect(() => verifyCursorExperimentEvidence(source([relayCall({ result: undefined })]), happy())).toThrow("incomplete or repeated");
  });
});

const spec: ExperimentSpec = { name: "experiment", command: "/synthetic/fake-mcp", args: [], env: [] };
async function rig(run: (h: ReturnType<typeof setup>) => unknown | Promise<unknown>): Promise<void> {
  const parent = join(process.cwd(), "scratch", "fix", "cursor-synthetic"); mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "experiment-"));
  try { await run(setup(home)); } finally { rmSync(home, { recursive: true, force: true }); }
}
function setup(home: string) {
  let starts = 0, finishes = 0, closes = 0, syncCloses = 0, terms = 0, failure: ReturnType<typeof experimentFailure> | null = null;
  const listeners = new Set<() => void>(), s = source();
  const relay: CursorExperimentRelay = { ...s, spec, token: "synthetic-secret", url: "http://127.0.0.1:12345/mcp", recordingPath: join(home, "record.jsonl"),
    get failureError() { return failure; }, start: async () => { starts++; }, finish: () => { finishes++; },
    fail: (error) => { failure ??= experimentFailure(error); for (const listener of listeners) listener(); },
    onFailure: (listener) => { const fn = () => listener(failure!); listeners.add(fn); return () => { listeners.delete(fn); }; },
    terminateProtocol: () => { terms++; }, close: async () => { closes++; }, closeSync: () => { syncCloses++; } };
  const experiment = new CursorExperimentRun(spec, home, home, {}, "literal prompt", relay);
  return { home, relay, experiment, records: s.records, state: () => ({ starts, finishes, closes, syncCloses, terms }) };
}

describe("Cursor experiment run", () => {
  test("prepare writes the one-server file and the permission file into the private state root, owner-only", () => rig(async (h) => {
    await Promise.all([h.experiment.prepare(), h.experiment.prepare()]);
    expect(h.state().starts).toBe(1);
    const root = join(h.home, ".cursor");
    expect(JSON.parse(readFileSync(join(root, "mcp.json"), "utf8"))).toEqual({ mcpServers: { experiment: {
      url: "http://127.0.0.1:12345/mcp", headers: { Authorization: "Bearer synthetic-secret" }, timeout: 7200 * 1000 } } });
    expect(JSON.parse(readFileSync(join(root, "cli-config.json"), "utf8"))).toEqual({ version: 1, permissions: { allow: ["Mcp(experiment:*)"], deny: [] } });
    for (const name of ["mcp.json", "cli-config.json"]) expect(statSync(join(root, name)).mode & 0o777).toBe(0o600);
    await h.experiment.close();
  }));
  test("a relay request takes the id of the started event that arrives later, and one event serves one request", () => rig(async (h) => {
    await h.experiment.prepare();
    let text = "", ended = false;
    h.experiment.start((value) => { text += value; }, () => { ended = true; }, () => {});
    expect([text, ended]).toEqual(["literal prompt", true]);
    const pending = h.relay.resolveCallId!({ relay_index: 0, name: "bash", input: { command: "marker" } }, {});
    const started = toolEvent("started");
    h.experiment.push(started.slice(0, 30)); h.experiment.push(started.slice(30));
    expect(await pending).toBe(ID);
    const second = h.relay.resolveCallId!({ relay_index: 1, name: "bash", input: { command: "marker" } }, {});
    h.experiment.push(toolEvent("completed") + RESULT_LINE);
    expect(h.experiment.finish()).toBe(happy());
    await expect(second).rejects.toThrow("lacks a native stdout identity");
    await h.experiment.complete();
    expect(h.state().finishes).toBe(1);
    expect(h.records.map((record) => record.kind)).toEqual(["harness_stdout", "model_tool_result", "result_comparison"]);
    await h.experiment.close();
    expect(h.state().closes).toBe(1);
  }));
  test("two open calls with the same tool and arguments are refused", () => rig(async (h) => {
    await h.experiment.prepare();
    h.experiment.push(toolEvent("started", { id: "a" }) + toolEvent("started", { id: "b" }));
    await expect(h.relay.resolveCallId!({ relay_index: 0, name: "bash", input: { command: "marker" } }, {})).rejects.toThrow("ambiguous");
    h.experiment.closeSync();
  }));
  test("an interrupted run records no delivery", () => rig(async (h) => {
    await h.experiment.prepare();
    h.experiment.push(happy()); h.experiment.finish({ timedOut: true });
    await expect(h.experiment.complete({ timedOut: true })).rejects.toThrow("interrupted");
    expect(h.records.filter((record) => record.kind === "model_tool_result")).toEqual([]);
    h.experiment.closeSync();
    expect(h.state().syncCloses).toBe(1);
  }));
  test("a server file that already exists in the private state root is not overwritten: prepare fails and the relay is failed", () => rig(async (h) => {
    mkdirSync(join(h.home, ".cursor"), { recursive: true });
    writeFileSync(join(h.home, ".cursor", "mcp.json"), "{}");
    await expect(h.experiment.prepare()).rejects.toThrow("EEXIST");
    expect(readFileSync(join(h.home, ".cursor", "mcp.json"), "utf8")).toBe("{}");
    expect(h.relay.failureError?.message).toContain("EEXIST");
    // The child is not given the prompt once the relay has failed.
    let text = "", ended = 0, aborted = 0;
    h.experiment.start((value) => { text += value; }, () => { ended++; }, () => { aborted++; });
    expect([text, ended, aborted]).toEqual(["", 0, 1]);
  }));
  test("a relay failure during the run aborts the child and ends a request that waits for its identity", () => rig(async (h) => {
    await h.experiment.prepare();
    let aborted = 0;
    h.experiment.start(() => {}, () => {}, () => { aborted++; });
    const pending = h.relay.resolveCallId!({ relay_index: 0, name: "bash", input: { command: "marker" } }, {});
    h.relay.fail(new Error("the probe server exited"));
    await expect(pending).rejects.toThrow("the probe server exited");
    expect(aborted).toBe(1);
    // After the protocol is closed a later failure no longer reaches the child.
    h.experiment.closeProtocol();
    h.relay.fail(new Error("second"));
    expect(aborted).toBe(1);
  }));
  test("a started event that repeats a call id fails the run: one id names one call", () => rig(async (h) => {
    await h.experiment.prepare();
    h.experiment.push(toolEvent("started") + toolEvent("started"));
    expect(h.relay.failureError).toMatchObject({ code: "call_id_unresolved", message: "Cursor native call identity is repeated or exceeds its bound" });
    await expect(h.relay.resolveCallId!({ relay_index: 0, name: "bash", input: { command: "marker" } }, {})).rejects.toThrow("repeated or exceeds its bound");
  }));
  test("stdout past the capture bound fails the run, and the capture keeps the bound's worth", () => rig(async (h) => {
    await h.experiment.prepare();
    expect([h.experiment.hasOutput, h.experiment.keptBytes()]).toEqual([false, 0]);
    h.experiment.push(RESULT_LINE);
    expect([h.experiment.hasOutput, h.experiment.keptBytes(), h.experiment.capturedOutput]).toEqual([true, RESULT_LINE.length, RESULT_LINE]);
    expect(h.relay.failureError).toBeNull();
    h.experiment.push("x".repeat(MAX_CAPTURE_BYTES));
    expect(h.relay.failureError).toMatchObject({ code: "harness_log_missing", message: "Cursor stdout exceeds the capture bound" });
    expect(h.experiment.capturedOutput.length).toBe(MAX_CAPTURE_BYTES);
    expect(h.experiment.keptBytes()).toBe(MAX_CAPTURE_BYTES + RESULT_LINE.length);
    expect(h.experiment.recordingPath).toBe(join(h.home, "record.jsonl"));
  }));
  test("a timeout ends a request that waits for its identity and stops the relay's server", () => rig(async (h) => {
    await h.experiment.prepare();
    const pending = h.relay.resolveCallId!({ relay_index: 0, name: "bash", input: { command: "marker" } }, {});
    h.experiment.terminateProtocol();
    await expect(pending).rejects.toThrow("lacks a native stdout identity");
    expect(h.state().terms).toBe(1);
  }));
  test("at most 64 requests wait for an identity at once", () => rig(async (h) => {
    await h.experiment.prepare();
    const waiting = Array.from({ length: 64 }, (_, index) => h.relay.resolveCallId!({ relay_index: index, name: "bash", input: { command: `c${index}` } }, {}));
    await expect(h.relay.resolveCallId!({ relay_index: 64, name: "bash", input: { command: "one more" } }, {})).rejects.toThrow("Cursor pending native identities exceed 64");
    h.experiment.finish();
    for (const result of await Promise.allSettled(waiting)) expect(result.status).toBe("rejected");
  }));
  test("a recording that cannot take the stdout record fails the relay, and the close still closes it", () => rig(async (h) => {
    await h.experiment.prepare();
    h.experiment.push(happy());
    (h.relay as { record: unknown }).record = () => { throw new Error("ENOSPC"); };
    await h.experiment.close();
    expect(h.relay.failureError?.message).toContain("ENOSPC");
    expect(h.state().closes).toBe(1);
  }));
  test("a late relay failure records no delivery", () => rig(async (h) => {
    await h.experiment.prepare(); h.experiment.push(happy()); h.experiment.finish();
    h.relay.finish = () => { throw new Error("late relay failure"); };
    await expect(h.experiment.complete()).rejects.toThrow("late relay failure");
    expect(h.records.filter((record) => record.kind === "model_tool_result" || record.kind === "result_comparison")).toEqual([]);
  }));
});

describe("Cursor experiment launch wiring", () => {
  test("the server and permission files name the experiment server alone", () => {
    expect(JSON.parse(cursorExperimentMcpJson("probe", "http://127.0.0.1:1/mcp", "t", 5))).toEqual({ mcpServers: { probe: {
      url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" }, timeout: 5000 } } });
    expect(JSON.parse(cursorExperimentCliConfig("probe")).permissions).toEqual({ allow: ["Mcp(probe:*)"], deny: [] });
  });
  test("an experiment launch keeps the MCP tool entry and approves its server; a plain tools-none launch does neither", () => {
    const request = { agent: "cursor", prompt: "p", tools: "none", sandboxed: true } as never;
    const plain = cursorRunArgs(request, "composer-2.5", ["--mode", "plan"]);
    expect(plain.slice(plain.indexOf("--allowed-tools"), plain.indexOf("--allowed-tools") + 2)).toEqual(["--allowed-tools", "reflect_tool_call"]);
    expect(plain).not.toContain("--approve-mcps");
    const experiment = cursorRunArgs(request, "composer-2.5", ["--mode", "plan"], true);
    expect(experiment.slice(experiment.indexOf("--allowed-tools"), experiment.indexOf("--allowed-tools") + 2)).toEqual(["--allowed-tools", "reflect_tool_call,mcp_tool_call"]);
    expect(experiment.at(-1)).toBe("--approve-mcps");
  });
  test("cursor is an experiment harness with a recorded floor and no result prefix", () => {
    expect(EXPERIMENT_MCP_HARNESSES.cursor).toEqual([]);
    expect(featureFloor("cursor", "experiment-mcp")).toBe("2026.12.10");
  });
  test("a name with no table entry is still refused, and cursor is not", () => {
    expect(() => assertExperimentMcpUnavailable("synthetic-harness" as never, "/spec.json")).toThrow("--experiment-mcp is unavailable: synthetic-harness has no verified experiment MCP mechanism");
    expect(() => assertExperimentMcpUnavailable("cursor", "/spec.json")).not.toThrow();
    expect(() => assertExperimentMcpUnavailable("cursor", undefined)).not.toThrow();
  });
  test("the recording path joins a result-json envelope only", () => {
    const request = { agent: "cursor", prompt: "p", resultJson: true } as never;
    const result = { stdout: JSON.stringify({ result: "x", codemux: { agent: "cursor" } }) + "\n", stderr: "", exitCode: 0, success: true };
    expect(JSON.parse(cursorExperimentResult(result, request, "/r.jsonl").stdout).codemux.recording).toBe("/r.jsonl");
    expect(cursorExperimentResult({ ...result, stdout: "plain\n" }, request, "/r.jsonl").stdout).toBe("plain\n");
    expect(cursorExperimentResult(result, { agent: "cursor", prompt: "p" } as never, "/r.jsonl")).toBe(result);
  });
});
