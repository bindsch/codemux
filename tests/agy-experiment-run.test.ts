import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_EXPERIMENT_AGENT, AgyExperimentRun, agyDisplayValue, agyExperimentAgentFile, agyExperimentMcpConfig, agyExperimentSettings } from "../src/agy-experiment-run.js";
import { AGY_ERROR_HEADER } from "../src/agy-experiment-evidence.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, EXPERIMENT_MCP_HARNESS_SCHEMAS } from "../src/experiment-mcp.js";
import { FEATURE_FLOORS } from "../src/harness-contracts.js";
import { AgyAdapter, markAgyIsolationProbe } from "../src/adapters/agy.js";
import { armExperimentFailure } from "../src/launch/experiment-arms.js";
import type { RunContext } from "../src/adapters/base.js";
import { PARITY } from "../src/parity/index.js";
import { AGY_BUILTINS } from "./helpers/agy-conversation.js";
import { CONVERSATION, failed, nativeCall, ensureRoot, setup, spec, removeRoot } from "./helpers/agy-experiment-setup.js";

afterAll(removeRoot);

describe("agy experiment run", () => {
  test("agy is an experiment harness with its floor and both opt-ins", () => {
    expect(EXPERIMENT_MCP_HARNESSES.agy).toEqual(["agy-error-header"]);
    expect(EXPERIMENT_MCP_HARNESS_SCHEMAS.agy).toEqual(["agy-tool-summary"]);
    expect(FEATURE_FLOORS.agy?.["experiment-mcp"]).toBe("1.5.25");
    for (const feature of ["run.experiment-mcp", "check.experiment-mcp"] as const) {
      expect(PARITY.agy[feature]).toMatchObject({ state: "supported", test: "tests/agy-experiment-run.test.ts" });
    }
    expect(() => new AgyExperimentRun({ ...spec, accept_harness_schema: [] }, ensureRoot(), ensureRoot(), {}, "p")).toThrow("agy-tool-summary");
    expect(() => new AgyExperimentRun({ ...spec, accept_harness_prefix: [] }, ensureRoot(), ensureRoot(), {}, "p")).toThrow("agy-error-header");
  });

  test("the spec validator names each missing opt-in", () => {
    const write = (name: string, body: object) => { const path = join(ensureRoot(), name); writeFileSync(path, JSON.stringify(body)); return path; };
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
    const request = (mode: string) => ({ agent: "agy" as const, prompt: "p", cwd: ensureRoot(), autonomy: "read-only" as const, sandboxed: true,
      hermetic: true, tools: "none" as const, experimentMcp: "/synthetic/spec.json", mode });
    expect(() => markAgyIsolationProbe(request("hermetic"), "hermetic")).not.toThrow();
    expect(() => markAgyIsolationProbe(request("control"), "control")).not.toThrow();
    for (const mode of ["tools", "tools-control", "login"] as const) {
      expect(() => markAgyIsolationProbe(request(mode), mode)).toThrow("plain read-only scode request");
    }
    expect(() => markAgyIsolationProbe({ agent: "agy", prompt: "p", cwd: ensureRoot(), autonomy: "read-only", sandboxed: true, hermetic: true }, "hermetic"))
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
    const arms = armExperimentFailure(new AgyAdapter({ PATH: "", HOME: ensureRoot() }), request, request, context, new Error("verification failed"),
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
