import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { KimiAdapter } from "../src/adapters/kimi.js";
import { KimiAcpEvidenceReader } from "../src/experiment-kimi-acp-reader.js";
import { KimiWireParser } from "../src/experiment-kimi-parser.js";
import { ExperimentKimiRun } from "../src/experiment-kimi-run.js";
import { allowOnlyKimiTools } from "../src/kimi-acp-home.js";
import { kimiAcpCarries } from "../src/kimi-acp-protocol.js";
import { parseKimiConfig } from "../src/kimi-hermetic.js";
import type { RunContext } from "../src/run-context.js";
import type { RunRequest } from "../src/types.js";
import { MARKER } from "./fixtures/experiment-mcp.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";
import { useLinuxScodeFloors } from "./helpers/scode-platform.js";

// Regression for the run.prompt-stdin cell on Kimi (2026-12-13): an
// experiment run kept its prompt in argv because the evidence check could
// read print mode's stdout only. It now rides `kimi acp` like every other
// carried prompt, and the evidence is read from the ACP updates. The same
// live run showed that Kimi 2.10.0 (wire protocol 1.5) writes no
// `agent.message.appended` record, which failed every Kimi experiment run.
useLinuxScodeFloors();

type Entry = Record<string, any>;
const SESSION = KIMI_STREAM_SESSION;
const update = (fields: Entry) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: fields } });
const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const USAGE = { inputOther: 10, output: 2, inputCacheCreation: 0 };

describe("the ACP evidence reader", () => {
  test("builds print mode's frames from the updates, with each tool name from the wire log", () => {
    const reader = new KimiAcpEvidenceReader();
    reader.accept({ jsonrpc: "2.0", id: 2, result: { sessionId: SESSION } });
    reader.accept(chunk("I will "));
    reader.accept(chunk("call it."));
    // The title is the tool's description, not its name.
    reader.accept(update({ sessionUpdate: "tool_call", toolCallId: "0:call-1", title: "Return the marker", kind: "other", status: "pending" }));
    reader.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", status: "in_progress", rawInput: { command: "echo hi" } }));
    reader.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", content: [{ type: "content", content: { type: "text", text: "live" } }] }));
    reader.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", status: "completed", rawOutput: "RESULT" }));
    reader.accept(chunk("Done"));
    reader.accept({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
    const names = new Map([["call-1", "mcp__experiment__bash"]]);
    expect(reader.frames((id) => names.get(id))).toEqual([
      { role: "assistant", content: "I will call it.", tool_calls: [{ type: "function", id: "call-1",
        function: { name: "mcp__experiment__bash", arguments: '{"command":"echo hi"}' } }] },
      { role: "tool", tool_call_id: "call-1", content: "RESULT" },
      { role: "assistant", content: "Done" },
      { role: "meta", type: "session.resume_hint", session_id: SESSION, command: `kimi -r ${SESSION}`,
        content: `To resume this session: kimi -r ${SESSION}` },
    ]);
  });

  test("a call id with colons resolves to the shortest suffix the wire log knows", () => {
    const reader = new KimiAcpEvidenceReader();
    reader.accept(update({ sessionUpdate: "tool_call", toolCallId: "turn:7:ns:call", rawInput: {} }));
    const frames = reader.frames((id) => (id === "ns:call" ? "mcp__experiment__bash" : undefined));
    expect((frames[0]!.tool_calls as Entry[])[0]!.id).toBe("ns:call");
  });

  test("a call whose arguments never parsed keeps its raw argument text", () => {
    const reader = new KimiAcpEvidenceReader();
    reader.accept(update({ sessionUpdate: "tool_call", toolCallId: "0:call-1", status: "pending",
      content: [{ type: "content", content: { type: "text", text: '{"command":' } }] }));
    reader.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: '{"command":"unterminated' } }] }));
    reader.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", status: "failed", rawOutput: "Invalid args" }));
    const frames = reader.frames(() => "mcp__experiment__bash");
    expect((frames[0]!.tool_calls as Entry[])[0]!.function.arguments).toBe('{"command":"unterminated');
    expect(frames[1]).toEqual({ role: "tool", tool_call_id: "call-1", content: "Invalid args" });
  });

  test("a call the wire log does not hold, a call with no id, and a second result all fail", () => {
    const unknown = new KimiAcpEvidenceReader();
    unknown.accept(update({ sessionUpdate: "tool_call", toolCallId: "0:call-9", rawInput: {} }));
    expect(() => unknown.frames(() => undefined)).toThrow('Kimi ACP tool call "0:call-9" has no record in the wire log');
    expect(() => new KimiAcpEvidenceReader().accept(update({ sessionUpdate: "tool_call" }))).toThrow("carries no call id");
    const twice = new KimiAcpEvidenceReader();
    twice.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:a", status: "completed", rawOutput: "x" }));
    expect(() => twice.accept(update({ sessionUpdate: "tool_call_update", toolCallId: "0:a", status: "failed", rawOutput: "y" })))
      .toThrow("two results for one tool call");
  });
});

describe("a wire log of protocol 1.5, which holds no message record", () => {
  const QUALIFIED = "mcp__experiment__lookup";
  function parsed(protocol: string | undefined) {
    const records: Entry[] = [];
    const parser = new KimiWireParser("experiment", () => new Set(["lookup"]),
      (kind, fields) => records.push({ kind, ...fields }), () => [{ name: "lookup", description: "test", inputSchema: {} }]);
    if (protocol !== undefined) parser.accept({ type: "metadata", protocol_version: protocol, min_protocol_version: "1.5" });
    parser.accept({ type: "llm.tools_snapshot", tools: [{ name: QUALIFIED, description: "test", parameters: {} }] });
    const loop = (event: Entry, time: number) => parser.accept({ type: "context.append_loop_event", agentId: "main", event, time });
    loop({ type: "tool.call", stepUuid: "step-1", uuid: "tool-1", toolCallId: "call-1", name: QUALIFIED, args: { query: "q" }, argsRaw: '{"query":"q"}' }, 1000);
    loop({ type: "tool.result", parentUuid: "tool-1", toolCallId: "call-1", result: { output: "found", durationMs: 144 } }, 1100);
    loop({ type: "step.end", uuid: "step-1", finishReason: "tool_use", usage: USAGE }, 1200);
    loop({ type: "content.part", stepUuid: "step-2", part: { type: "think", think: "hidden" } }, 1300);
    loop({ type: "content.part", stepUuid: "step-2", part: { type: "text", text: "answer" } }, 1300);
    loop({ type: "step.end", uuid: "step-2", finishReason: "end_turn", usage: USAGE }, 1400);
    return { parser, records };
  }

  const parsedWithoutMinimum = (protocol: string | undefined) => {
    const made = parsed(undefined);
    if (protocol !== undefined) made.parser.accept({ type: "metadata", protocol_version: protocol });
    return made;
  };

  test("is read from the loop events: the provider's projection is built from the loop result", () => {
    const { parser, records } = parsed("1.5");
    parser.finish();
    expect(parser.assistantFrames()).toEqual([{ text: "", callIds: ["call-1"] }, { text: "answer", callIds: [] }]);
    expect(parser.calls[0]).toMatchObject({ wireContent: [{ type: "text", text: "found" }],
      content: [{ type: "text", text: "Wall time: 0.144 seconds\nfound" }], header: "Wall time: 0.144 seconds\n" });
    expect(records.filter((record) => record.kind === "model_tool_result")).toEqual([{ kind: "model_tool_result", call_id: "call-1",
      content: [{ type: "text", text: "Wall time: 0.144 seconds\nfound" }], output: [{ type: "text", text: "Wall time: 0.144 seconds\nfound" }],
      wire_content: [{ type: "text", text: "found" }], source: "loop_tool_result", item: { output: "found", durationMs: 144 } }]);
  });

  // Review of 2026-12-28, round 4: any string counted as the minimum.
  test.each([["1.5", ""], ["1.5", "garbage"], ["1.5", "1.6"], ["1.4", "1.4"], ["1.5x", "1.5"], ["1.5", 1.5]])(
    "a metadata line with protocol %p and minimum %p does not stand for a log without message records", (protocol, minimum) => {
      const { parser } = parsed(undefined);
      parser.accept({ type: "metadata", protocol_version: protocol, min_protocol_version: minimum });
      expect(() => parser.finish()).toThrow("Kimi wire log holds no message record");
    });

  test("a later protocol with its minimum is accepted", () => {
    const { parser } = parsed(undefined);
    parser.accept({ type: "metadata", protocol_version: "1.10", min_protocol_version: "1.5" });
    parser.finish();
    expect(parser.calls).toHaveLength(1);
  });

  // Kimi 2.5.2 and older wrote protocol "1.4" and "1.5" without
  // `min_protocol_version`, and repeated every message in a record of its own.
  // Such a log without one was cut off (review of 2026-12-28, edges 5).
  test.each([["1.4"], ["1.5"], [undefined], ["garbage"]])("an older or unstated log (%p) without message records is no evidence", (protocol) => {
    const { parser, records } = parsedWithoutMinimum(protocol);
    expect(() => parser.finish()).toThrow("Kimi wire log holds no message record");
    expect(records.filter((record) => record.kind === "model_tool_result")).toEqual([]);
  });

  test("a 1.5 log that does hold a message record keeps the message checks", () => {
    const { parser } = parsed("1.5");
    parser.accept({ type: "agent.message.appended", message: { message: { role: "assistant", content: [], toolCalls: [] }, meta: {} } });
    expect(() => parser.finish()).toThrow("Kimi assistant message count does not match completed steps");
  });
});

describe("a Kimi experiment run with a prompt from a file", () => {
  const contexts: { adapter: KimiAdapter; context: RunContext }[] = [];
  afterEach(async () => {
    for (const { adapter, context } of contexts.splice(0)) {
      try { await adapter.cleanupRun(context); } catch { /* A failed fixture keeps its verdict. */ }
    }
  });

  function setup() {
    const parent = resolve("scratch/kimi-acp-experiment");
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, "run-"));
    const cwd = join(root, "work");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const home = join(root, "operator");
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    const specPath = join(root, "spec.json");
    writeFileSync(specPath, JSON.stringify({ name: "experiment", command: process.execPath,
      args: ["--no-env-file", "--no-install", `--config=${resolve("bunfig.runtime.toml")}`, resolve("tests/fixtures/experiment-mcp.ts")],
      env: [], recording: join(root, "recordings"), accept_harness_prefix: ["kimi-wall-time"] }));
    const request: RunRequest = { agent: "kimi", prompt: "SECRET-PROMPT-TEXT call the tool", cwd, hermetic: true, tools: "none",
      autonomy: "read-only", sandboxed: true, experimentMcp: specPath, resultJson: true, promptOffArgv: true };
    return { adapter: new KimiAdapter({ HOME: home }, home), request, cwd };
  }

  test("is carried over kimi acp; only the control probe keeps print mode", () => {
    const { adapter, request } = setup();
    expect(kimiAcpCarries(request)).toBe(true);
    expect(kimiAcpCarries({ ...request, experimentMcp: undefined, experimentProjectSettings: true, tools: undefined, autonomy: "low" })).toBe(true);
    expect(kimiAcpCarries({ ...request, hermetic: false })).toBe(false);
    expect(adapter.promptInArgv(request)).toBe(false);
    const big = { ...request, prompt: "x".repeat(40_000) };
    expect(() => adapter.validateRunRequest(big)).not.toThrow();
    expect(() => adapter.prepareRun(request, undefined, undefined, { printOnly: true })).toThrow("cannot be prepared for a print-only preview");
  });

  test("a project-settings run is gated before any home is made", () => {
    const { adapter, request } = setup();
    expect(() => adapter.prepareRun({ ...request, experimentMcp: undefined, experimentProjectSettings: true, tools: undefined, autonomy: "medium" }))
      .toThrow("requires --auto low for kimi");
  });

  test("the tool allowlist of a private home replaces what was there and refuses an empty list", () => {
    const { cwd } = setup();
    writeFileSync(join(cwd, "config.toml"), '[tools]\ndisabled = ["Bash"]\nenabled = ["Read"]\n');
    allowOnlyKimiTools(cwd, ["mcp__experiment__*"]);
    expect(parseKimiConfig(readFileSync(join(cwd, "config.toml"), "utf8")).tools).toEqual({ disabled: ["Bash"], enabled: ["mcp__experiment__*"] });
    expect(() => allowOnlyKimiTools(cwd, [])).toThrow("needs at least one entry");
  });

  test("passes the evidence check from the ACP updates and a protocol 1.5 wire log, with the prompt on stdin only", async () => {
    const { adapter, request } = setup();
    const context = adapter.prepareRun(request);
    contexts.push({ adapter, context });
    const experiment = context.experimentKimi!;
    expect(context.stdoutSink).toBe(experiment);
    expect(experiment).toBeInstanceOf(ExperimentKimiRun);
    const command = adapter.buildRunCommand(request, context);
    expect(command.slice(-2)).toEqual(["kimi", "acp"]);
    expect(command.join(" ")).not.toContain("SECRET-PROMPT-TEXT");
    await experiment.prepare();
    const brand = context.kimiHermeticHome!.kimiHome;
    expect((parseKimiConfig(readFileSync(join(brand, "config.toml"), "utf8")).tools as Entry).enabled).toEqual(["mcp__experiment__*"]);

    // The fake harness: the MCP calls Kimi makes, its wire log, and its ACP stdout.
    const server = JSON.parse(readFileSync(join(brand, "mcp.json"), "utf8")).mcpServers.experiment;
    const post = async (id: number, method: string, params?: object) => (await fetch(server.url, { method: "POST",
      headers: { ...server.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) })).json() as Promise<any>;
    const wire = join(brand, "sessions", "workspace", SESSION, "agents", "main", "wire.jsonl");
    mkdirSync(dirname(wire), { recursive: true });
    const write = (record: Entry) => appendFileSync(wire, JSON.stringify(record) + "\n");
    const loop = (event: Entry, time: number) => write({ type: "context.append_loop_event", agentId: "main", event, time });

    const written: string[] = [];
    let ended = false;
    experiment.start((line) => written.push(line), () => { ended = true; }, () => {}, request.cwd);
    const reply = (result: Entry) => experiment.push(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(written.at(-1)!).id, result }) + "\n");
    reply({ protocolVersion: 1 });
    reply({ sessionId: SESSION });
    reply({});
    expect(JSON.parse(written.at(-1)!)).toMatchObject({ method: "session/prompt",
      params: { prompt: [{ type: "text", text: "SECRET-PROMPT-TEXT call the tool" }] } });

    await post(1, "initialize", {});
    const listed = await post(2, "tools/list");
    write({ type: "metadata", protocol_version: "1.5", created_at: 1, min_protocol_version: "1.5" });
    write({ type: "turn.prompt", agentId: "main", turnId: 0, time: 900 });
    write({ type: "llm.tools_snapshot", agentId: "main", tools: listed.result.tools.map((tool: Entry) =>
      ({ name: "mcp__experiment__" + tool.name, description: tool.description ?? "", parameters: tool.inputSchema })), time: 1000 });
    loop({ type: "tool.call", uuid: "tool-uuid", turnId: "0", step: 1, stepUuid: "step-1", toolCallId: "native-call-1",
      name: "mcp__experiment__bash", args: { command: "marker" }, argsRaw: '{"command":"marker"}' }, 1100);
    experiment.push(JSON.stringify(update({ sessionUpdate: "tool_call", toolCallId: "0:native-call-1", title: "Return the fixed experiment marker.",
      kind: "other", status: "in_progress", rawInput: { command: "marker" } })) + "\n");
    const called = await post(3, "tools/call", { name: "bash", arguments: { command: "marker" } });
    expect(called.result.content).toEqual([{ type: "text", text: MARKER }]);
    loop({ type: "tool.result", parentUuid: "tool-uuid", toolCallId: "native-call-1", result: { output: MARKER, durationMs: 144 } }, 1200);
    experiment.push(JSON.stringify(update({ sessionUpdate: "tool_call_update", toolCallId: "0:native-call-1", status: "completed", rawOutput: MARKER })) + "\n");
    loop({ type: "step.end", uuid: "step-1", turnId: "0", step: 1, finishReason: "tool_use", usage: USAGE }, 1300);
    write({ type: "usage.record", agentId: "main", usageScope: "turn", usage: USAGE, time: 1300 });
    loop({ type: "content.part", uuid: "part-2", turnId: "0", step: 2, stepUuid: "step-2", part: { type: "text", text: "OK done" } }, 1400);
    experiment.push(JSON.stringify(chunk("OK ")) + "\n" + JSON.stringify(chunk("done")) + "\n");
    loop({ type: "step.end", uuid: "step-2", turnId: "0", step: 2, finishReason: "end_turn", usage: USAGE }, 1500);
    write({ type: "usage.record", agentId: "main", usageScope: "turn", usage: USAGE, time: 1500 });
    write({ type: "turn.ended", agentId: "main", turnId: 0, reason: "completed", time: 1600 });
    write({ type: "prompt.completed", agentId: "main", reason: "completed", time: 1600 });
    reply({ stopReason: "end_turn" });
    for (let waited = 0; !ended && waited < 10_000; waited += 25) await Bun.sleep(25);
    expect(ended).toBe(true);

    const output = experiment.finish({ timedOut: false });
    expect(output.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { role: "assistant", content: "OK done" },
      { role: "meta", type: "session.resume_hint", session_id: SESSION, command: `kimi -r ${SESSION}`, content: `To resume this session: kimi -r ${SESSION}` },
    ]);
    await experiment.complete();
    const records = readFileSync(experiment.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(records.filter((record) => record.kind === "result_comparison")).toMatchObject([{ call_id: "native-call-1", equal: true,
      harness_prefix: "kimi-wall-time", header: "Wall time: 0.144 seconds\n" }]);
    expect(records.filter((record) => record.kind === "failure")).toEqual([]);
    expect(JSON.stringify(records)).not.toContain(Buffer.from("SECRET-PROMPT-TEXT").toString("base64").slice(0, 16));
  }, 30_000);

  test("a failed turn in the wire log fails the run though the ACP prompt ended with end_turn", async () => {
    const { adapter, request } = setup();
    const context = adapter.prepareRun(request);
    contexts.push({ adapter, context });
    const experiment = context.experimentKimi!;
    await experiment.prepare();
    const brand = context.kimiHermeticHome!.kimiHome;
    const server = JSON.parse(readFileSync(join(brand, "mcp.json"), "utf8")).mcpServers.experiment;
    const post = async (id: number, method: string) => (await fetch(server.url, { method: "POST",
      headers: { ...server.headers, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) })).json() as Promise<any>;
    await post(1, "initialize");
    const listed = await post(2, "tools/list");
    const wire = join(brand, "sessions", "workspace", SESSION, "agents", "main", "wire.jsonl");
    mkdirSync(dirname(wire), { recursive: true });
    const write = (record: Entry) => appendFileSync(wire, JSON.stringify(record) + "\n");
    write({ type: "metadata", protocol_version: "1.5", min_protocol_version: "1.5" });
    write({ type: "llm.tools_snapshot", agentId: "main", tools: listed.result.tools.map((tool: Entry) =>
      ({ name: "mcp__experiment__" + tool.name, description: tool.description ?? "", parameters: tool.inputSchema })), time: 1000 });
    write({ type: "context.append_loop_event", agentId: "main", event: { type: "content.part", stepUuid: "step-1", part: { type: "text", text: "partial" } }, time: 1100 });
    write({ type: "context.append_loop_event", agentId: "main", event: { type: "step.end", uuid: "step-1", finishReason: "end_turn", usage: USAGE }, time: 1200 });
    write({ type: "usage.record", agentId: "main", usageScope: "turn", usage: USAGE, time: 1200 });
    write({ type: "turn.ended", agentId: "main", turnId: 0, reason: "failed", error: { code: "provider", message: "boom" }, time: 1300 });
    const written: string[] = [];
    experiment.start((line) => written.push(line), () => {}, () => {}, request.cwd);
    const reply = (result: Entry) => experiment.push(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(written.at(-1)!).id, result }) + "\n");
    reply({ protocolVersion: 1 }); reply({ sessionId: SESSION }); reply({});
    experiment.push(JSON.stringify(chunk("partial")) + "\n");
    reply({ stopReason: "end_turn" });
    experiment.finish({ timedOut: false });
    await expect(experiment.complete()).rejects.toThrow('kimi acp turn ended as "failed" (provider: boom)');
  }, 30_000);
});
