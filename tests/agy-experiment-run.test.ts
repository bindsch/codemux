import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_EXPERIMENT_AGENT, AgyExperimentRun, agyDeniedByRule, agyDisplayValue, agyExperimentAgentFile, agyExperimentMcpConfig, agyExperimentSettings, type AgyExperimentRelay } from "../src/agy-experiment-run.js";
import { AGY_ERROR_HEADER } from "../src/agy-experiment-evidence.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, EXPERIMENT_MCP_HARNESS_SCHEMAS, type ExperimentSpec } from "../src/experiment-mcp.js";
import { experimentFailure, type ExperimentFailure, type ExperimentRecord } from "../src/experiment-records.js";
import type { ExperimentRelayCall } from "../src/experiment-relay.js";
import { FEATURE_FLOORS } from "../src/harness-contracts.js";
import { AgyAdapter, markAgyIsolationProbe } from "../src/adapters/agy.js";
import { armExperimentFailure } from "../src/launch/experiment-arms.js";
import type { RunContext } from "../src/adapters/base.js";
import { PARITY } from "../src/parity/index.js";
import { AGY_BUILTINS, agyDeclared, agyModelRequestBytes, writeAgyConversation, type SyntheticCall } from "./helpers/agy-conversation.js";

const parent = join(process.cwd(), "scratch", "fix", "agy-experiment-run");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CONVERSATION = "11111111-2222-3333-4444-555555555555";
const bash = { name: "bash", description: "Return the marker.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
const spec: ExperimentSpec = { name: "lab", command: "/synthetic/probe", args: [], env: [],
  accept_harness_schema: ["agy-tool-summary"], accept_harness_prefix: ["agy-error-header"] };

function setup(label: string) {
  const home = mkdtempSync(join(root, `${label}-`));
  const records: Array<{ kind: string; fields: Record<string, unknown> }> = [];
  const listeners = new Set<() => void>();
  let failure: ExperimentFailure | null = null;
  let definitions: typeof bash[] | undefined;
  const counts = { starts: 0, preloads: 0, finishes: 0, closes: 0 };
  const relay: AgyExperimentRelay = {
    spec, token: "synthetic-secret", url: "http://127.0.0.1:12345/mcp", recordingPath: join(home, "recording.jsonl"),
    calls: [],
    get toolDefinitions() { return definitions; },
    get failureError() { return failure; },
    record: ((kind: string, fields: Record<string, unknown>) => { records.push({ kind, fields }); }) as ExperimentRecord,
    start: async () => { counts.starts++; },
    preloadInventory: async (protocol: string) => { counts.preloads++; expect(protocol).toBe("2025-11-25"); definitions = [bash]; return definitions; },
    finish: () => { counts.finishes++; },
    fail: (error: unknown) => { failure ??= experimentFailure(error); for (const listener of listeners) listener(); },
    onFailure: (listener: (error: Error) => void) => { const call = () => listener(failure!); listeners.add(call); return () => { listeners.delete(call); }; },
    terminateProtocol: () => {}, close: async () => { counts.closes++; }, closeSync: () => { counts.closes++; },
  };
  const run = new AgyExperimentRun(spec, home, home, {}, "the prompt", relay);
  const frame = (value: unknown) => run.push(`${JSON.stringify(value)}\n`);
  const init = () => frame({ event: "init", conversation_id: CONVERSATION, init: { tools: ["read_file"] } });
  const result = (status = "SUCCESS") => frame({ event: "result", result: { conversation_id: CONVERSATION, status, response: "x" } });
  const step = (index: number, state: string, name: string, parameters?: unknown, extra: Record<string, unknown> = {}) =>
    frame({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: index, state, step_type: "tool",
      tool_name: name, tool_info: { name, ...(parameters === undefined ? {} : { parameters }), ...extra } } });
  /** One relay call the way the relay drives it: resolve, then the result. */
  const dispatch = async (name: string, input: unknown, token: unknown, text = "MARK", isError = false) => {
    const call: ExperimentRelayCall = { relay_index: relay.calls.length, name, input };
    call.call_id = await relay.resolveCallId!(call, { params: { _meta: { progressToken: token }, name, arguments: input } });
    call.result = { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
    (relay.calls as ExperimentRelayCall[]).push(call);
    return call;
  };
  const database = (calls: SyntheticCall[], tools = [...AGY_BUILTINS, agyDeclared("lab", bash)]) => {
    const directory = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(directory, { recursive: true });
    writeAgyConversation(join(directory, `${CONVERSATION}.db`), [agyModelRequestBytes([], []), agyModelRequestBytes(tools, calls)]);
  };
  return { home, relay, run, records, counts, init, result, step, dispatch, database, failure: () => failure };
}
const nativeCall = (step: number, args: unknown, result: string, isError = false): SyntheticCall =>
  ({ id: `call_${step}`, name: "mcp_lab_bash", arguments: args, step, result, isError });
const failed = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; return "none"; } catch (error) { return (error as { code?: string }).code ?? String(error); }
};

describe("agy experiment run", () => {
  test("agy is an experiment harness with its floor and both opt-ins", () => {
    expect(EXPERIMENT_MCP_HARNESSES.agy).toEqual(["agy-error-header"]);
    expect(EXPERIMENT_MCP_HARNESS_SCHEMAS.agy).toEqual(["agy-tool-summary"]);
    expect(FEATURE_FLOORS.agy?.["experiment-mcp"]).toBe("1.5.25");
    for (const feature of ["run.experiment-mcp", "check.experiment-mcp"] as const) {
      expect(PARITY.agy[feature]).toMatchObject({ state: "supported", test: "tests/agy-experiment-run.test.ts" });
    }
    expect(() => new AgyExperimentRun({ ...spec, accept_harness_schema: [] }, root, root, {}, "p")).toThrow("agy-tool-summary");
    expect(() => new AgyExperimentRun({ ...spec, accept_harness_prefix: [] }, root, root, {}, "p")).toThrow("agy-error-header");
  });

  test("the spec validator names each missing opt-in", () => {
    const write = (name: string, body: object) => { const path = join(root, name); writeFileSync(path, JSON.stringify(body)); return path; };
    const base = { name: "lab", command: "/synthetic/probe", args: [], env: [] };
    expect(() => assertExperimentMcpUnavailable("agy", write("none.json", base))).toThrow('accept_harness_schema: ["agy-tool-summary"]');
    expect(() => assertExperimentMcpUnavailable("agy", write("schema.json", { ...base, accept_harness_schema: ["agy-tool-summary"] })))
      .toThrow('accept_harness_prefix: ["agy-error-header"]');
    expect(() => assertExperimentMcpUnavailable("agy", write("both.json", { ...base, accept_harness_schema: ["agy-tool-summary"], accept_harness_prefix: ["agy-error-header"] }))).not.toThrow();
  });

  test("the planted configuration: one authenticated entry, every tool eager, built-ins denied", async () => {
    const { home, relay, run, counts } = setup("plant");
    await run.prepare();
    await run.prepare();
    expect(counts).toMatchObject({ starts: 1, preloads: 1 });
    const config = join(home, ".gemini", "config", "mcp_config.json");
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers: { lab: { url: relay.url,
      headers: { Authorization: "Bearer synthetic-secret" }, timeoutSeconds: 7200, tools: { bash: { eager: true } } } } });
    expect(agyExperimentMcpConfig({ ...relay, toolDefinitions: undefined })).toMatchObject({ mcpServers: { lab: { tools: {} } } });
    const agent = readFileSync(join(home, ".gemini", "config", "agents", AGY_EXPERIMENT_AGENT, "agent.md"), "utf8");
    expect(agent).toBe(agyExperimentAgentFile());
    expect(agent.split("\n")).toEqual(expect.arrayContaining([`name: ${AGY_EXPERIMENT_AGENT}`, "mainAgent: true", "inheritMcp: true", "tools: []"]));
    // No body: agy's own prompt sections stay.
    expect(agent.trimEnd().endsWith("---")).toBe(true);
    const settings = JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    expect(settings).toEqual(agyExperimentSettings("lab"));
    expect(settings.permissions.allow).toEqual(["mcp(lab/*)"]);
    expect(settings.permissions.deny).toContain("command(*)");
    expect(settings.permissions.deny).not.toContain("mcp(*)");
  });

  test("the check's control home keeps its planted settings and gets the experiment permissions", async () => {
    const { home, run } = setup("control");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await Bun.write(join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ mcpServers: { planted: { command: "x" } }, permissions: { allow: ["command(*)"] } }));
    await run.prepare();
    const settings = JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    expect(settings.mcpServers).toEqual({ planted: { command: "x" } });
    expect(settings.permissions).toEqual(agyExperimentSettings("lab").permissions);
  });

  test("the canary check may mark only its hermetic and control probes with an experiment", () => {
    const request = (mode: string) => ({ agent: "agy" as const, prompt: "p", cwd: root, autonomy: "read-only" as const, sandboxed: true,
      hermetic: true, tools: "none" as const, experimentMcp: "/synthetic/spec.json", mode });
    expect(() => markAgyIsolationProbe(request("hermetic"), "hermetic")).not.toThrow();
    expect(() => markAgyIsolationProbe(request("control"), "control")).not.toThrow();
    for (const mode of ["tools", "tools-control", "login"] as const) {
      expect(() => markAgyIsolationProbe(request(mode), mode)).toThrow("plain read-only scode request");
    }
    expect(() => markAgyIsolationProbe({ agent: "agy", prompt: "p", cwd: root, autonomy: "read-only", sandboxed: true, hermetic: true }, "hermetic"))
      .toThrow("plain read-only scode request");
  });

  test("a home that already holds a configuration is refused", async () => {
    const { home, run, failure } = setup("reused");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    await Bun.write(join(home, ".gemini", "config", "mcp_config.json"), "{}");
    await expect(run.prepare()).rejects.toThrow();
    expect(failure()).not.toBeNull();
  });

  test("the prompt is one stream-json user frame", () => {
    const { run } = setup("stdin");
    const written: string[] = [];
    let ended = 0;
    run.start((text) => written.push(text), () => { ended++; }, () => {});
    expect(written).toEqual([`${JSON.stringify({ event: "user", message: { content: "the prompt" } })}\n`]);
    expect(ended).toBe(1);
  });

  test("a verified run records the identity, the delivery, and a denied built-in as the model's error", async () => {
    const { run, records, counts, init, result, step, dispatch, database, relay } = setup("verified");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
    // The stream leaves Cwd out of its display; the request carries it.
    const first = await dispatch("bash", { command: "marker", Cwd: "/x" }, "token-uuid:2");
    expect(first.call_id).toBe(`${CONVERSATION}:2`);
    step(2, "DONE", "mcp_lab_bash", { command: "marker" }, { output: "MARK" });
    // An empty argument object has no parameters field in the stream.
    step(4, "ACTIVE", "mcp_lab_bash");
    await dispatch("bash", {}, "token-uuid:4", "boom", true);
    step(4, "ERROR", "mcp_lab_bash", undefined, { error: { type: "TOOL_ERROR", message: "boom" } });
    step(6, "ACTIVE", "read_file", { Path: "/etc/hostname" });
    step(6, "ERROR", "read_file", { Path: "/etc/hostname" }, { error: { type: "TOOL_ERROR",
      message: 'permission check failed for read_file "/etc/hostname": Permission denied for read_file(/etc/hostname). Matches user-configured deny rule.' } });
    database([nativeCall(2, { command: "marker", Cwd: "/x", toolSummary: "Run marker" }, "MARK"),
      nativeCall(4, { toolSummary: "x" }, `${AGY_ERROR_HEADER}boom`, true),
      // The denied built-in attempt is in agy's record too.
      { id: "call_6", name: "read_file", arguments: { Path: "/etc/hostname" }, step: 6, isError: true,
        result: `${AGY_ERROR_HEADER}permission check failed for read_file "/etc/hostname": Permission denied for read_file(/etc/hostname). Matches user-configured deny rule.` }]);
    result();
    run.finish({ timedOut: false });
    await run.complete({ timedOut: false });
    expect(relay.failureError).toBeNull();
    expect(counts.finishes).toBe(1);
    const kinds = (kind: string) => records.filter((record) => record.kind === kind).map((record) => record.fields);
    expect(kinds("model_tool_error")).toEqual([expect.objectContaining({ call_id: `${CONVERSATION}:6`, name: "read_file" })]);
    expect(kinds("tool_call_identified")).toEqual([
      { call_id: `${CONVERSATION}:2`, native_tool_call_id: "call_2" }, { call_id: `${CONVERSATION}:4`, native_tool_call_id: "call_4" }]);
    expect(kinds("model_tool_result").map((fields) => [fields.output, fields.is_error, fields.evidence_boundary]))
      .toEqual([["MARK", false, "agy-generation-record"], [`${AGY_ERROR_HEADER}boom`, true, "agy-generation-record"]]);
    expect(kinds("result_comparison")[1]).toMatchObject({ equal: true, harness: "agy", harness_prefix: "agy-error-header", header: AGY_ERROR_HEADER });
    const copy = kinds("agy_evidence_copy")[0]!.path as string;
    expect(copy.endsWith(".agy-conversation.db")).toBe(true);
    expect(existsSync(copy)).toBe(true);
    expect(kinds("harness_stdout")).toHaveLength(1);
    await run.close();
    expect(counts.closes).toBe(1);
  });

  test.each([
    ["no step index in the progress token", "plain-token", "mcp_lab_bash", { command: "marker" }],
    ["a step that names another tool", "t:2", "mcp_lab_other", { command: "marker" }],
    ["a step with other arguments", "t:2", "mcp_lab_bash", { command: "other" }],
  ])("%s leaves the call unresolved", async (_label, token, name, parameters) => {
    const { run, init, step, dispatch } = setup("unresolved");
    await run.prepare();
    init();
    step(2, "ACTIVE", name, parameters);
    expect(await failed(dispatch("bash", { command: "marker" }, token))).toBe("call_id_unresolved");
  });

  test("a step that already finished cannot identify a request, and __proto__ is a tool like any other", async () => {
    const { run, init, step, dispatch, relay } = setup("finished");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
    step(2, "DONE", "mcp_lab_bash", { command: "marker" }, { output: "MARK" });
    expect(await failed(dispatch("bash", { command: "marker" }, "t:2"))).toBe("call_id_unresolved");
    const config = agyExperimentMcpConfig({ ...relay, toolDefinitions: [{ name: "__proto__" }, { name: "bash" }] });
    expect(JSON.parse(JSON.stringify(config)).mcpServers.lab.tools).toEqual(JSON.parse('{"__proto__":{"eager":true},"bash":{"eager":true}}'));
    expect(JSON.stringify(config)).toContain('"__proto__":{"eager":true}');
  });

  test("one step cannot carry two requests, and a step the stream never announced fails once it ends", async () => {
    const { run, init, step, dispatch } = setup("claimed");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
    await dispatch("bash", { command: "marker" }, "t:2");
    expect(await failed(dispatch("bash", { command: "marker" }, "t:2"))).toBe("call_id_unresolved");
    const pending = failed(dispatch("bash", { command: "marker" }, "t:8"));
    run.finish({ timedOut: false });
    expect(await pending).toBe("call_id_unresolved");
  });

  test.each([
    ["a built-in that ran", (s: ReturnType<typeof setup>) => { s.step(6, "DONE", "search_web", { query: "x" }, { output: "r" }); s.database([]); s.result(); }, "unknown_tool"],
    ["a built-in error that is not a deny rule", (s: ReturnType<typeof setup>) => { s.step(6, "ERROR", "read_file", {}, { error: { message: "no such file" } }); s.database([]); s.result(); }, "unknown_tool"],
    ["no conversation database", (s: ReturnType<typeof setup>) => { s.result(); }, "harness_log_missing"],
    ["a lazy inventory", (s: ReturnType<typeof setup>) => { s.database([], [...AGY_BUILTINS, { name: "call_mcp_tool", schema: {} }]); s.result(); }, "inventory_mismatch"],
    ["no result event", (s: ReturnType<typeof setup>) => { s.database([]); }, "harness_log_missing"],
    ["a result event that is not a success", (s: ReturnType<typeof setup>) => { s.database([]); s.result("ERROR"); }, "harness_log_missing"],
    ["two result events", (s: ReturnType<typeof setup>) => { s.database([]); s.result(); s.result(); }, "harness_log_missing"],
    ["a result event of another conversation", (s: ReturnType<typeof setup>) => { s.database([]);
      s.run.push(`${JSON.stringify({ event: "result", result: { conversation_id: "other", status: "SUCCESS" } })}\n`); }, "harness_log_missing"],
    ["a result event that lists denied actions", (s: ReturnType<typeof setup>) => { s.database([]);
      s.run.push(`${JSON.stringify({ event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS", denied_actions: [{ action: "write_file" }] } })}\n`); }, "harness_log_missing"],
    ["a refused built-in whose recorded result is a success", (s: ReturnType<typeof setup>) => {
      s.step(6, "ERROR", "read_file", { Path: "/x" }, { error: { message: 'permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule.' } });
      s.database([{ id: "call_6", name: "read_file", arguments: {}, step: 6, result: "SUCCESS: secret contents" }]); s.result(); }, "unknown_tool"],
    ["an unknown frame", (s: ReturnType<typeof setup>) => { s.database([]); s.run.push(`${JSON.stringify({ event: "surprise" })}\n`); s.result(); }, "protocol"],
    ["a frame after the result", (s: ReturnType<typeof setup>) => { s.database([]); s.result();
      s.run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 9, state: "DONE", step_type: "agent_response" } })}\n`); }, "protocol"],
    ["a built-in that showed output and then a refusal", (s: ReturnType<typeof setup>) => {
      const refusal = 'permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule.';
      s.step(6, "ACTIVE", "read_file", { Path: "/x" }, { output: "secret contents" });
      s.step(6, "ERROR", "read_file", { Path: "/x" }, { error: { message: refusal } });
      s.database([{ id: "call_6", name: "read_file", arguments: {}, step: 6, result: `${AGY_ERROR_HEADER}${refusal}`, isError: true }]); s.result(); }, "unknown_tool"],
    ["a step whose frames state different parameters", (s: ReturnType<typeof setup>) => {
      s.step(4, "ACTIVE", "list_resources", { ServerName: "other" }); s.step(4, "DONE", "list_resources", {});
      s.database([{ id: "call_4", name: "list_resources", arguments: { ServerName: "lab" }, step: 4, result: "none" }]); s.result(); }, "protocol"],
    ["a built-in whose frame carried a null output before its refusal", (s: ReturnType<typeof setup>) => {
      const refusal = 'permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule.';
      s.step(6, "ACTIVE", "read_file", { Path: "/x" }, { output: null });
      s.step(6, "ERROR", "read_file", { Path: "/x" }, { error: { message: refusal } });
      s.database([{ id: "call_6", name: "read_file", arguments: {}, step: 6, result: `${AGY_ERROR_HEADER}${refusal}`, isError: true }]); s.result(); }, "unknown_tool"],
    ["a second init frame", (s: ReturnType<typeof setup>) => { s.init(); s.database([]); s.result(); }, "protocol"],
    ["a denied built-in step whose recorded call names another tool", (s: ReturnType<typeof setup>) => {
      s.step(6, "ERROR", "read_file", { Path: "/x" }, { error: { message: 'permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule.' } });
      s.database([{ id: "call_6", name: "manage_task", arguments: {}, step: 6, result: "ok" }]); s.result(); }, "unknown_tool"],
    ["a step index that changes its tool", (s: ReturnType<typeof setup>) => { s.step(2, "ACTIVE", "mcp_lab_bash", {}); s.step(2, "DONE", "run_command", {}); s.database([]); s.result(); }, "protocol"],
    ["a built-in call in the database that the stream never showed", (s: ReturnType<typeof setup>) => {
      s.database([{ id: "call_9", name: "manage_task", arguments: {}, step: 2, result: "ok" }]); s.result(); }, "unknown_tool"],
    ["a tool step of another conversation", (s: ReturnType<typeof setup>) => {
      s.run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: "other-conversation", step_index: 2, state: "ERROR", step_type: "tool", tool_name: "read_file" } })}\n`);
      s.database([]); s.result(); }, "unknown_tool"],
  ])("%s fails the run", async (_label, arrange, code) => {
    const state = setup("failing");
    await state.run.prepare();
    state.init();
    arrange(state);
    state.run.finish({ timedOut: false });
    expect(await failed(state.run.complete({ timedOut: false }))).toBe(code);
  });

  test.each([
    ["run_command", "DONE", { output: "uid=1000" }],
    ["command", "DONE", {}],
    ["unsandboxed", "ACTIVE", {}],
    ["subagent", "DONE", {}],
  ])("a built-in reported under its own step type %s (%s) fails the run", async (stepType, state, info) => {
    // No tool name anywhere: the step type itself names the built-in.
    const { run, init, database } = setup("typed");
    await run.prepare();
    init();
    run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 6, state, step_type: stepType, tool_info: info } })}\n`);
    database([]);
    run.push(`${JSON.stringify({ event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS" } })}\n`);
    run.finish({ timedOut: false });
    expect(await failed(run.complete({ timedOut: false }))).toBe("unknown_tool");
  });

  test("only a refusal under a planted deny rule counts as denied", () => {
    // The two messages agy 1.5.25 printed live on 2026-12-07.
    expect(agyDeniedByRule('permission check failed for read_file "/etc/hostname": Permission denied for read_file(/etc/hostname). Matches user-configured deny rule.')).toBe(true);
    expect(agyDeniedByRule('permission check failed for unsandboxed "marker": Permission denied for unsandboxed(marker). Matches user-configured deny rule.')).toBe(true);
    // Anything but that whole message: a command's own output that quotes
    // it, another action, the experiment's own action, or no rule mark.
    expect(agyDeniedByRule('Command output: permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule.')).toBe(false);
    expect(agyDeniedByRule('permission check failed for read_file "/x": Permission denied for read_file(/x). Matches user-configured deny rule. exit 1')).toBe(false);
    expect(agyDeniedByRule("cat: note.txt says: Matches user-configured deny rule")).toBe(false);
    expect(agyDeniedByRule('permission check failed for search_web "x": Permission denied for search_web(x). Matches user-configured deny rule.')).toBe(false);
    expect(agyDeniedByRule('permission check failed for mcp "lab/bash": Permission denied for mcp(lab/bash). Matches user-configured deny rule.')).toBe(false);
    expect(agyDeniedByRule('permission check failed for read_file "/x": Permission denied for read_file(/x).')).toBe(false);
    // The action comes from the fixed prefix: an argument cannot supply another one.
    expect(agyDeniedByRule('permission check failed for search_web "x": Permission denied for read_file(x). Matches user-configured deny rule.')).toBe(false);
    expect(agyDeniedByRule('permission check failed for search_web "a: Permission denied for read_file(": Permission denied for search_web(a). Matches user-configured deny rule.')).toBe(false);
    expect(agyDeniedByRule(undefined)).toBe(false);
  });

  test("resource reads of the experiment server are recorded and allowed, named or unnamed in the stream", async () => {
    const { run, records, init, result, step, dispatch, database, relay } = setup("resources");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
    await dispatch("bash", { command: "marker" }, "t:2");
    step(2, "DONE", "mcp_lab_bash", { command: "marker" }, { output: "MARK" });
    // The live shapes of 2026-12-07: a named start and an unnamed finish,
    // and a step whose only frame is unnamed.
    step(4, "ACTIVE", "list_resources", { ServerName: "lab" });
    run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 4, state: "DONE", step_type: "unknown" } })}\n`);
    run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 6, state: "DONE", step_type: "unknown" } })}\n`);
    database([nativeCall(2, { command: "marker", toolSummary: "x" }, "MARK"),
      { id: "call_4", name: "list_resources", arguments: { ServerName: "lab" }, step: 4, result: "MCP server lab does not have any resources" },
      { id: "call_6", name: "read_resource", arguments: { ServerName: "lab", Uri: "x://y" }, step: 6, result: "Encountered error in tool execution: no resources", isError: true }]);
    result();
    run.finish({ timedOut: false });
    await run.complete({ timedOut: false });
    expect(relay.failureError).toBeNull();
    expect(records.filter((record) => record.kind === "harness_builtin_call").map((record) => [record.fields.call_id, record.fields.name, record.fields.harness_output]))
      .toEqual([[`${CONVERSATION}:4`, "list_resources", "MCP server lab does not have any resources"],
        [`${CONVERSATION}:6`, "read_resource", "Encountered error in tool execution: no resources"]]);
    expect(records.filter((record) => record.kind === "model_tool_result")).toHaveLength(1);
  });

  test("an experiment call agy's schema check refuses is the model's error, if the record shows the model got that error", async () => {
    const error = "invalid arguments:\n- at '/quantity': got string, want integer";
    const arrange = async (recorded: string, isError = true, recordedCommand: unknown = 5) => {
      const state = setup("invalid-args");
      await state.run.prepare();
      state.init();
      state.step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
      await state.dispatch("bash", { command: "marker" }, "t:2");
      state.step(2, "DONE", "mcp_lab_bash", { command: "marker" }, { output: "MARK" });
      state.step(4, "ERROR", "mcp_lab_bash", { command: 5 }, { error: { type: "TOOL_ERROR", message: error } });
      state.database([nativeCall(2, { command: "marker", toolSummary: "x" }, "MARK"), nativeCall(4, { command: recordedCommand, toolSummary: "x" }, recorded, isError)]);
      state.result();
      state.run.finish({ timedOut: false });
      return state;
    };
    const good = await arrange(`Encountered error in tool validation: ${error}`);
    await good.run.complete({ timedOut: false });
    expect(good.relay.failureError).toBeNull();
    expect(good.records.filter((record) => record.kind === "model_tool_error").map((record) => record.fields))
      .toEqual([{ call_id: `${CONVERSATION}:4`, name: "mcp_lab_bash", input: { command: 5 }, harness_output: error }]);
    expect(good.records.filter((record) => record.kind === "model_tool_result")).toHaveLength(1);
    // A refusal whose frame states no parameters is not compared on them.
    const unstated = setup("invalid-args-unstated");
    await unstated.run.prepare();
    unstated.init();
    unstated.step(4, "ERROR", "mcp_lab_bash", undefined, { error: { type: "TOOL_ERROR", message: error } });
    // The rejected arguments need not be an object, or JSON at all.
    unstated.database([{ ...nativeCall(4, {}, `Encountered error in tool validation: ${error}`, true), arguments: "[not json" }]);
    unstated.result();
    unstated.run.finish({ timedOut: false });
    await unstated.run.complete({ timedOut: false });
    expect(unstated.relay.failureError).toBeNull();
    // The recorded arguments must be the ones the stream showed.
    const other = await arrange(`Encountered error in tool validation: ${error}`, true, "different");
    expect(await failed(other.run.complete({ timedOut: false }))).toBe("protocol");
    for (const state of [await arrange("MARK", false), await arrange(`Encountered error in tool execution: ${error}`), await arrange(`Encountered error in tool validation: other`)]) {
      expect(await failed(state.run.complete({ timedOut: false }))).toBe("protocol");
    }
  });

  test("a refusal reported under its own step type, without a tool name, is still the model's error", async () => {
    const { run, records, init, result, database, relay } = setup("typed-denial");
    const refusal = 'permission check failed for unsandboxed "x": Permission denied for unsandboxed(x). Matches user-configured deny rule.';
    await run.prepare();
    init();
    run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 6, state: "ERROR", step_type: "unsandboxed", tool_info: { error: { message: refusal } } } })}\n`);
    database([{ id: "call_6", name: "unsandboxed", arguments: {}, step: 6, result: `${AGY_ERROR_HEADER}${refusal}`, isError: true }]);
    result();
    run.finish({ timedOut: false });
    await run.complete({ timedOut: false });
    expect(relay.failureError).toBeNull();
    expect(records.filter((record) => record.kind === "model_tool_error").map((record) => record.fields.name)).toEqual(["unsandboxed"]);
  });

  test("a resource step the stream names or addresses differently from the database fails", async () => {
    for (const [name, parameters] of [["list_resources", { ServerName: "other" }], ["read_resource", { ServerName: "lab" }],
      ["list_resources", { ServerName: "lab", Uri: "x://other" }]] as const) {
      const { run, init, result, step, database } = setup("disagree");
      await run.prepare();
      init();
      step(4, "ACTIVE", name, parameters);
      database([{ id: "call_4", name: "list_resources", arguments: { ServerName: "lab" }, step: 4, result: "none" }]);
      result();
      run.finish({ timedOut: false });
      expect(await failed(run.complete({ timedOut: false }))).toBe("protocol");
    }
  });

  test.each([
    ["an unnamed step that is manage_task", { id: "call_6", name: "manage_task", arguments: {}, step: 6, result: "ok" }],
    ["an unnamed step that reads another server's resources", { id: "call_6", name: "list_resources", arguments: { ServerName: "other" }, step: 6, result: "x" }],
    ["an unnamed step the database does not hold", null],
  ])("%s fails the run", async (_label, recorded) => {
    const { run, init, result, database } = setup("unnamed");
    await run.prepare();
    init();
    run.push(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: 6, state: "DONE", step_type: "unknown" } })}\n`);
    database(recorded ? [recorded] : []);
    result();
    run.finish({ timedOut: false });
    expect(await failed(run.complete({ timedOut: false }))).toBe("unknown_tool");
  });

  test.each([
    ["ERROR", { error: { type: "TOOL_ERROR", message: "connection refused" } }],
    ["DONE", { output: "MARK" }],
  ])("an experiment tool step (%s) with no relay request fails the run: the server was not asked", async (state, info) => {
    const { run, init, result, step, database } = setup("ghost");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "marker" });
    step(2, state, "mcp_lab_bash", { command: "marker" }, info);
    database([nativeCall(2, { command: "marker", toolSummary: "x" }, "MARK")]);
    result();
    run.finish({ timedOut: false });
    expect(await failed(run.complete({ timedOut: false }))).toBe("protocol");
  });

  test("the evidence copy refuses a link in place of the conversation database", async () => {
    const { home, run, init, failure } = setup("linked");
    await run.prepare();
    init();
    const directory = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(directory, { recursive: true });
    const secret = join(home, "outside-secret");
    await Bun.write(secret, "SECRET");
    symlinkSync(secret, join(directory, `${CONVERSATION}.db`));
    run.finish({ timedOut: false });
    await failed(run.complete({ timedOut: false }));
    expect(failure()).not.toBeNull();
    expect(readdirSync(home).filter((name) => name.includes("agy-conversation"))).toEqual([]);
  });

  test("the evidence copy refuses a conversations directory that is a link to somewhere else", async () => {
    const { home, run, init, result, failure } = setup("linked-directory");
    await run.prepare();
    init();
    const outside = join(home, "outside");
    mkdirSync(outside);
    writeAgyConversation(join(outside, `${CONVERSATION}.db`), [agyModelRequestBytes([...AGY_BUILTINS, agyDeclared("lab", bash)], [])]);
    symlinkSync(outside, join(home, ".gemini", "antigravity-cli", "conversations"));
    result();
    run.finish({ timedOut: false });
    expect(await failed(run.complete({ timedOut: false }))).toBe("harness_log_missing");
    expect(failure()?.message).toContain("not a plain directory");
    expect(readdirSync(home).filter((name) => name.includes("agy-conversation"))).toEqual([]);
  });

  test("an interrupted run and a malformed stream fail closed", async () => {
    const interrupted = setup("interrupted");
    await interrupted.run.prepare();
    interrupted.init();
    interrupted.database([]);
    interrupted.run.finish({ timedOut: true });
    expect(await failed(interrupted.run.complete({ timedOut: true }))).toBe("harness_log_missing");
    const malformed = setup("malformed");
    await malformed.run.prepare();
    malformed.run.push("not json\n");
    expect(String(malformed.failure()?.code)).toBe("protocol");
    const unindexed = setup("unindexed");
    await unindexed.run.prepare();
    unindexed.run.push(`${JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE" } })}\n`);
    expect(String(unindexed.failure()?.code)).toBe("call_id_unresolved");
  });

  test("a run whose verification failed still reports the reply and the usage, not the raw stream", () => {
    const stream = [
      { event: "init", conversation_id: CONVERSATION, init: { tools: [] } },
      { event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS", response: "the reply\n",
        usage: { input_tokens: 40000, output_tokens: 12, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 40012 } } },
    ].map((frame) => JSON.stringify(frame)).join("\n") + "\n";
    const relay = { failureError: null, fail: () => {} };
    const context = { experimentAgy: { capturedOutput: stream, relay } } as unknown as RunContext;
    const request = { agent: "agy" as const, prompt: "p", resultJson: true, experimentMcp: "/synthetic/spec.json", tools: "none" as const };
    const arms = armExperimentFailure(new AgyAdapter({ PATH: "", HOME: root }), request, request, context, new Error("verification failed"),
      { capturedResult: { stdout: stream, stderr: "", exitCode: 0, success: true } });
    expect(arms.processed?.stdout).not.toContain('"event":"init"');
    const envelope = JSON.parse(arms.processed!.stdout);
    expect(envelope.response).toBe("the reply\n");
    expect(envelope.codemux.usage.input_tokens).toBe(40000);
  });

  test("a last frame without its newline is read; a malformed tail fails the run", async () => {
    const complete = setup("no-newline");
    await complete.run.prepare();
    complete.init();
    complete.database([]);
    complete.run.push(JSON.stringify({ event: "result", result: { conversation_id: CONVERSATION, status: "SUCCESS" } }));
    complete.run.finish({ timedOut: false });
    await complete.run.complete({ timedOut: false });
    expect(complete.relay.failureError).toBeNull();
    const garbage = setup("garbage-tail");
    await garbage.run.prepare();
    garbage.init();
    garbage.database([]);
    garbage.result();
    garbage.run.push("{not json");
    garbage.run.finish({ timedOut: false });
    expect(await failed(garbage.run.complete({ timedOut: false }))).toBe("protocol");
  });

  test("the display projection: 512 runes plus an ellipsis, recursively", () => {
    const long = "é".repeat(600);
    expect(agyDisplayValue("short")).toBe("short");
    expect(agyDisplayValue(long)).toBe(`${"é".repeat(512)}…`);
    expect(agyDisplayValue({ a: [long, 1, null], b: { c: true } })).toEqual({ a: [`${"é".repeat(512)}…`, 1, null], b: { c: true } });
  });
});
