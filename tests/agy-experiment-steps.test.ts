import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { agyDeniedByRule } from "../src/agy-experiment-run.js";
import { AGY_ERROR_HEADER } from "../src/agy-experiment-evidence.js";
import { AGY_BUILTINS, agyDeclared, agyModelRequestBytes, writeAgyConversation } from "./helpers/agy-conversation.js";
import { CONVERSATION, bash, failed, nativeCall, setup, removeRoot } from "./helpers/agy-experiment-setup.js";

afterAll(removeRoot);

// Steps that are not a served experiment call: built-in refusals, resource
// reads, unnamed frames, experiment calls that never reached the relay or
// that agy's schema check refused; and the evidence copy (split from
// agy-experiment-run.test.ts).
describe("agy experiment run: other steps and the evidence copy", () => {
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

});
