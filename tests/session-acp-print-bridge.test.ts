// The permission channel of Kimi and OpenCode sessions
// (src/session/kimi-ask-driver.ts, src/session/opencode-ask-driver.ts):
// at --auto low a turn runs over the harness's ACP server behind the print
// bridge (src/session/acp-print-bridge.ts), each session/request_permission
// goes to the caller, and the turn is rendered in the print wire the
// driver reads. The frames are the shapes of Kimi 2.10.0 and OpenCode
// 1.19.5, recorded live on 2026-12-24 (scratch/parity/review26/perm/evidence).
import { hermeticShadowPaths } from "../src/hermetic-shadow.js";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpOutputText } from "../src/session/acp-print-bridge.js";
import { KIMI_PRINT_RENDERER, KimiAskSessionDriver, kimiAcpPlan, kimiProjectSkillDirs } from "../src/session/kimi-ask-driver.js";
import { buildKimiSessionCommand, kimiSessionCapabilities, parseKimiStreamLine } from "../src/session/kimi-session.js";
import { OPENCODE_PRINT_RENDERER, OpenCodeAskSessionDriver, openCodeAcpPlan, openCodeTurnPart, readOpenCodeStoreTotals } from "../src/session/opencode-ask-driver.js";
import { buildOpenCodeTurnCommand } from "../src/session/opencode-command.js";
import { opencodeSessionCapabilities, parseOpenCodeRunLine } from "../src/session/opencode-session.js";
import type { AutonomyLevel } from "../src/types.js";
import { FakeAcpServer } from "./helpers/fake-acp-server.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

type Event = Record<string, any>;
const KIMI_ID = "session_3124394b-66d4-4886-9b23-def49fd089a4", OPENCODE_ID = "ses_d593d2f5fffe1uYMFOCIY9I1dL";
const RESUME = { sessionCapabilities: { resume: {} } };
const tick = async () => { for (let pass = 0; pass < 40; pass++) await Promise.resolve(); await new Promise((done) => setTimeout(done, 2)); for (let pass = 0; pass < 40; pass++) await Promise.resolve(); };

function rig(agent: "kimi" | "opencode", options: Record<string, unknown> = {}) {
  const events: Event[] = [], children: (FakeTurnProcess & { ended: number; stopped: number })[] = [], commands: string[][] = [];
  const base = {
    resumeSessionId: null, autonomy: "low" as AutonomyLevel, cwd: mkdtempSync(join(tmpdir(), "codemux-acp-print-")), hermetic: false, sandboxed: true, sandboxTrust: "standard" as const,
    sandboxNoNet: false, sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null,
    harnessHome: join(tmpdir(), "codemux-acp-print-none"), providerBaseUrl: null, ...options,
    spawnTurn: async (argv: string[]) => {
      commands.push(argv);
      const child = Object.assign(fakeTurnProcess(), { ended: 0, stopped: 0 });
      // A print turn's input closes at once and the process runs on: the test ends it.
      child.endInput = () => { child.ended += 1; if (options.exitOnEof !== false) child.exit(0); };
      child.requestStop = () => { child.stopped += 1; child.exit(null, "SIGTERM"); };
      children.push(child);
      return child;
    },
    sink: (line: string) => { events.push(JSON.parse(line)); },
  };
  const driver = agent === "kimi" ? new KimiAskSessionDriver(base as never) : new OpenCodeAskSessionDriver(base as never);
  const code = driver.run();
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const open = async (id: string, capabilities: Event = RESUME) => {
    send({ type: "user", text: "prompt text" }); await tick();
    const acp = new FakeAcpServer(children.at(-1)!, (text) => driver.handleHarnessLine(text), id, capabilities);
    const methods: string[] = [];
    for (let round = 0; round < 6; round++) { methods.push(...acp.serve()); await tick(); }
    return { acp, methods };
  };
  return { driver, events, children, commands, send, open, cwd: base.cwd,
    of: (type: string) => events.filter((event) => event.type === type),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); rmSync(base.cwd, { recursive: true, force: true }); return exit; } };
}

const OPENCODE_ASK = 'OPENCODE_PERMISSION={"edit":"ask","bash":"ask","webfetch":"ask","websearch":"ask"}'; // the asking rule (src/session/asking-rule.ts)

describe("the ACP plan of a print command", () => {
  test("kimi: the environment assignments stay, the flags become ACP requests, and --agent-file keeps the print mode", async () => {
    const plain = kimiAcpPlan(buildKimiSessionCommand({ prompt: "do it", model: "kimi-code/k3", resumeSessionId: KIMI_ID }), tmpdir())!;
    expect(plain.argv).toEqual(["kimi", "acp"]);
    expect([plain.prompt, plain.resumeId]).toEqual(["do it", KIMI_ID]);
    const calls: unknown[] = [];
    await plain.configure!(async (method, params) => { calls.push([method, params]); return {}; });
    // A session keeps the mode of its last turn, and a print turn leaves `auto`.
    expect(calls).toEqual([["session/set_mode", { modeId: "default" }], ["session/set_model", { modelId: "kimi-code/k3" }]]);
    const home = kimiAcpPlan(buildKimiSessionCommand({ prompt: "p", brandHome: "/brand" }), tmpdir())!;
    expect(home.argv).toEqual(["env", "KIMI_CODE_HOME=/brand", "kimi", "acp"]);
    expect(kimiAcpPlan(["kimi", "--agent-file", "/f", "--output-format", "stream-json", "--prompt", "p"], tmpdir())).toBeNull();
    expect(kimiAcpPlan(["kimi", "acp"], tmpdir())).toBeNull();
    expect(kimiSessionCapabilities().permissions && opencodeSessionCapabilities().permissions).toBe(true);
  });

  test("kimi: a hermetic turn runs over ACP in a project with a skills directory too, because the turn's sandbox hides it", () => {
    const project = mkdtempSync(join(tmpdir(), "codemux-kimi-project-"));
    try {
      mkdirSync(join(project, ".git"));
      mkdirSync(join(project, "sub"));
      const hermetic = buildKimiSessionCommand({ prompt: "p", hermeticHome: "/private/home" });
      expect(hermetic).toContain("--skills-dir");
      expect(kimiProjectSkillDirs(join(project, "sub"))).toEqual([]);
      const plan = kimiAcpPlan(hermetic, join(project, "sub"))!;
      expect(plan.argv.slice(-2)).toEqual(["kimi", "acp"]);
      expect(plan.argv).toContain("HOME=/private/home");
      expect(plan.argv).not.toContain("--skills-dir");
      // The directory Kimi would discover from the project's root. The sandbox of a hermetic turn hides it
      // (HERMETIC_SHADOW_NAMES.kimi), so the turn asks; a plan made without that sandbox keeps the print mode.
      mkdirSync(join(project, ".agents", "skills"), { recursive: true });
      expect(kimiProjectSkillDirs(join(project, "sub"))).toEqual([join(project, ".agents", "skills")]);
      expect(kimiAcpPlan(hermetic, join(project, "sub"))).toBeNull();
      expect(kimiAcpPlan(hermetic, join(project, "sub"), true)!.argv.slice(-2)).toEqual(["kimi", "acp"]);
      expect(hermeticShadowPaths("kimi", join(project, "sub"))).toContain(join(project, ".agents"));
      // A session that loads the project's files passes no --skills-dir, and asks.
      expect(kimiAcpPlan(buildKimiSessionCommand({ prompt: "p", hermeticHome: "/private/home", projectSettings: true }), join(project, "sub"))).not.toBeNull();
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  test("opencode: `run` becomes `acp` after the same prefix and --pure; agent, model and variant become ACP requests", async () => {
    const argv = buildOpenCodeTurnCommand({ autonomy: "low", model: "codemux/stand-in", effort: "high", resumeSessionId: OPENCODE_ID });
    const plan = openCodeAcpPlan(argv)!;
    expect(plan.argv).toEqual(["env", OPENCODE_ASK, "opencode", "--pure", "acp"]);
    expect(plan.resumeId).toBe(OPENCODE_ID);
    const calls: unknown[] = [];
    await plan.configure!(async (method, params) => { calls.push([method, params]); return {}; });
    expect(calls).toEqual([["session/set_mode", { modeId: "build" }], ["session/set_model", { modelId: "codemux/stand-in" }], ["session/set_config_option", { configId: "effort", value: "high" }]]);
    expect(openCodeAcpPlan(["env", "XDG_DATA_HOME=/d", "OPENCODE_CONFIG_CONTENT={}", "opencode", "run", "--format", "json", "--agent", "build"])!.argv)
      .toEqual(["env", "XDG_DATA_HOME=/d", "OPENCODE_CONFIG_CONTENT={}", OPENCODE_ASK, "opencode", "acp"]);
    expect(openCodeAcpPlan(["opencode", "session", "list"])).toBeNull();
  });

  test("opencode: the turn's usage is the difference of the store's session totals", () => {
    const data = mkdtempSync(join(tmpdir(), "codemux-opencode-store-"));
    try {
      mkdirSync(join(data, "opencode"));
      const database = new Database(join(data, "opencode", "opencode.db"));
      database.run("CREATE TABLE session (id TEXT PRIMARY KEY, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)");
      database.run("INSERT INTO session VALUES (?, 0.5, 100, 20, 0, 40, 0)", [OPENCODE_ID]);
      const plan = openCodeAcpPlan(["env", `XDG_DATA_HOME=${data}`, "opencode", "run", "--format", "json", "--session", OPENCODE_ID])!;
      database.run("UPDATE session SET cost = 0.75, tokens_input = 110, tokens_output = 26, tokens_cache_read = 50 WHERE id = ?", [OPENCODE_ID]);
      database.close();
      expect(plan.usage!(OPENCODE_ID)).toEqual({ tokens: { input: 10, output: 6, reasoning: 0, cache: { read: 10, write: 0 }, total: 26 }, cost: 0.25 });
      expect(readOpenCodeStoreTotals(join(data, "opencode"), "ses_unknown0000")).toBeNull();
      expect(openCodeTurnPart({ input: 5, output: 0, reasoning: 0, read: 0, write: 0, cost: 0 }, { input: 1, output: 0, reasoning: 0, read: 0, write: 0, cost: 0 })).toBeNull();
      // A new session starts from zero, and a store that names nothing leaves the ACP result's own usage.
      expect(openCodeAcpPlan(["env", `XDG_DATA_HOME=${data}`, "opencode", "run", "--format", "json"])!.usage!(OPENCODE_ID)).toEqual(
        { tokens: { input: 110, output: 26, reasoning: 0, cache: { read: 50, write: 0 }, total: 186 }, cost: 0.75 });
      expect(openCodeAcpPlan(["env", `XDG_DATA_HOME=${join(data, "none")}`, "opencode", "run", "--format", "json"])!.usage!(OPENCODE_ID)).toBeNull();
    } finally { rmSync(data, { recursive: true, force: true }); }
  });

  test("the rendered lines are lines the drivers' own parsers accept", () => {
    const call = { id: "c1", name: "Bash", input: { command: "ls" }, kind: "execute" };
    const kimi = [...KIMI_PRINT_RENDERER.text(KIMI_ID, "hello"), ...KIMI_PRINT_RENDERER.toolCall(KIMI_ID, call), ...KIMI_PRINT_RENDERER.toolResult(KIMI_ID, call, "done", false),
      ...KIMI_PRINT_RENDERER.end(KIMI_ID, null), ...KIMI_PRINT_RENDERER.error(null, "failed")].map((line) => parseKimiStreamLine(line, { knownSessionId: null }));
    expect(kimi.map((parsed) => parsed.kind)).toEqual(["assistant", "assistant", "tool_result", "resume_hint", "error"]);
    expect(kimi[1]).toMatchObject({ toolCalls: [{ callId: "c1", name: "Bash", input: { command: "ls" } }] });
    expect(KIMI_PRINT_RENDERER.session(KIMI_ID)).toEqual([]);
    const opencode = [...OPENCODE_PRINT_RENDERER.session(OPENCODE_ID), ...OPENCODE_PRINT_RENDERER.text(OPENCODE_ID, "hello"), ...OPENCODE_PRINT_RENDERER.toolCall(OPENCODE_ID, call),
      ...OPENCODE_PRINT_RENDERER.toolResult(OPENCODE_ID, call, [{ type: "content", content: { type: "text", text: "done" } }], false), ...OPENCODE_PRINT_RENDERER.toolResult(OPENCODE_ID, call, null, true),
      ...OPENCODE_PRINT_RENDERER.end(OPENCODE_ID, { inputTokens: 5, outputTokens: 3, totalTokens: 8 }), ...OPENCODE_PRINT_RENDERER.error(OPENCODE_ID, "failed")]
      .map((line) => parseOpenCodeRunLine(line, { knownSessionId: OPENCODE_ID }));
    expect(opencode.map((parsed) => parsed.kind)).toEqual(["unknown", "text", "tool_use", "tool_use", "step_finish", "error"]);
    expect(opencode[2]).toMatchObject({ tool: "Bash", output: "done", isError: false });
    expect(opencode[3]).toMatchObject({ isError: true, errorText: "the tool call did not complete" });
    expect(opencode[4]).toMatchObject({ usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } });
    expect(opencode[5]).toMatchObject({ message: "failed" });
    expect(OPENCODE_PRINT_RENDERER.error(null, "failed")).toEqual([]);
    expect(OPENCODE_PRINT_RENDERER.end(OPENCODE_ID, null)).toEqual([]);
    expect([acpOutputText("x"), acpOutputText(null), acpOutputText({ a: 1 })]).toEqual(["x", "", "{\"a\":1}"]);
  });
});

describe("the kimi driver asks the caller", () => {
  test("a shell call is asked about, answered with the once or the reject option, and the turn reads as a print turn", async () => {
    const h = rig("kimi");
    const { acp, methods } = await h.open(KIMI_ID);
    expect(h.commands[0]).toEqual(["kimi", "acp"]);
    expect(methods).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
    expect(acp.request("session/prompt")!.params.prompt).toEqual([{ type: "text", text: "prompt text" }]);
    acp.update({ sessionUpdate: "tool_call", toolCallId: "0:call-1", title: "Bash", kind: "execute", status: "pending", content: [{ type: "content", content: { type: "text", text: "{\"command\":\"ls\"}" } }] });
    const options = [{ optionId: "approve_once", name: "Approve once", kind: "allow_once" }, { optionId: "approve_always", name: "Approve for this session", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];
    const asked = acp.ask({ toolCallId: "0:call-1", title: "Bash", content: [{ type: "content", content: { type: "text", text: "ls" } }] }, options); await tick();
    const request = h.of("permission_request")[0]!;
    // The request names no arguments: those of the call's announcement are added as rawInput.
    expect(request).toMatchObject({ request_id: "permission-1", tool: "Bash", options: ["allow", "deny"], input: { toolCallId: "0:call-1", rawInput: { command: "ls" } } });
    expect(JSON.parse(request.raw).method).toBe("session/request_permission");
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await tick();
    expect(acp.answer(asked)!.result).toEqual({ outcome: { outcome: "selected", optionId: "approve_once" } });
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "0:call-1", status: "completed", rawOutput: "Command executed successfully." });
    const second = acp.ask({ toolCallId: "0:call-2", title: "Bash" }, options); await tick();
    h.send({ type: "permission_response", request_id: "permission-2", decision: "deny" }); await tick();
    expect(acp.answer(second)!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny" }); await tick();
    expect(h.of("input_rejected").map((event) => event.reason)).toEqual(["unknown_request"]);
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DO" } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NE" } });
    expect(h.children[0]!.ended).toBe(0);
    acp.finish(); await tick();
    expect(h.children[0]!.ended).toBe(1);
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow", "deny"]);
    expect(h.of("tool_call")[0]).toMatchObject({ call_id: "0:call-1", name: "Bash", input: { command: "ls" } });
    expect(h.of("tool_result")[0]).toMatchObject({ call_id: "0:call-1", output: "Command executed successfully." });
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    // The identity arrives with the rendered resume hint, as on a print turn.
    expect(h.of("session_started")[0]!.session_id).toBe(KIMI_ID);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a later turn reopens the session without a replay; an interrupt supersedes; a failed dialogue fails the turn", async () => {
    const h = rig("kimi", { resumeSessionId: KIMI_ID });
    const { acp, methods } = await h.open(KIMI_ID);
    expect(methods).toEqual(["initialize", "session/resume", "session/set_mode", "session/prompt"]);
    expect(acp.request("session/resume")!.params.sessionId).toBe(KIMI_ID);
    acp.ask({ toolCallId: "0:call-1", title: "Bash" }); await tick();
    h.send({ type: "interrupt" }); await tick();
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["superseded"]);
    expect(h.children[0]!.stopped).toBe(1);
    expect(h.of("turn_completed")[0]!.finish).toBe("interrupted");
    const again = await h.open(KIMI_ID);
    h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: again.acp.request("session/prompt")!.id, error: { code: -32000, message: "auth.login_required" } }));
    await tick();
    expect(h.of("turn_completed")[1]).toMatchObject({ finish: "failed", reason: "Kimi ACP session/prompt failed: auth.login_required" });
    expect(await h.end()).toBe(0);
  });

  test("when the caller's input closes, a pending request is superseded and answered with the reject option", async () => {
    const h = rig("kimi");
    const { acp } = await h.open(KIMI_ID);
    const first = acp.ask({ toolCallId: "0:call-1", title: "Bash" }); await tick();
    h.driver.handleCallerEnd(); await tick();
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["superseded"]);
    expect(acp.answer(first)!.result.outcome).toEqual({ outcome: "selected", optionId: "no" });
    // A decision sent after the end is not the bridge's to answer anymore.
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await tick();
    expect(h.of("permission_resolved")).toHaveLength(1);
    await h.end();
  });

  test("a turn outside low is the print turn", async () => {
    const h = rig("kimi", { autonomy: "medium", exitOnEof: false });
    h.send({ type: "user", text: "prompt text" }); await tick();
    expect(h.commands[0]).toEqual(["kimi", "--output-format", "stream-json", "--prompt", "prompt text"]);
    expect(h.children[0]!.wrote).toEqual([]);
    h.driver.handleHarnessLine(JSON.stringify({ role: "assistant", content: "answer" }));
    h.driver.handleHarnessLine(KIMI_PRINT_RENDERER.end(KIMI_ID, null)[0]!);
    h.children[0]!.exit(0); await tick();
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["answer"]);
    expect(await h.end()).toBe(0);
  });
});

describe("the opencode driver asks the caller", () => {
  test("a question about a path outside the working directory goes to the caller; the turn reads as a run turn", async () => {
    const h = rig("opencode", { model: "codemux/stand-in" });
    const { acp, methods } = await h.open(OPENCODE_ID);
    expect(h.commands[0]).toEqual(["env", OPENCODE_ASK, "opencode", "--pure", "acp"]);
    expect(methods).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
    expect(acp.request("session/prompt")!.params.prompt).toEqual([{ type: "text", text: "prompt text" }]);
    // The session is known before the prompt: the first rendered line names it.
    expect(h.of("session_started")[0]!.session_id).toBe(OPENCODE_ID);
    acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "write", kind: "edit", status: "pending", locations: [], rawInput: {} });
    const options = [{ optionId: "once", kind: "allow_once", name: "Allow once" }, { optionId: "always", kind: "allow_always", name: "Always allow" }, { optionId: "reject", kind: "reject_once", name: "Reject" }];
    const asked = acp.ask({ toolCallId: "call-1", title: "/outside", kind: "other", status: "pending", rawInput: { filepath: "/outside/alpha.txt", parentDir: "/outside" } }, options); await tick();
    // The request's title is the path it asks about: the tool's name is the call's own title.
    expect(h.of("permission_request")[0]).toMatchObject({ tool: "write", input: { toolCallId: "call-1", rawInput: { filepath: "/outside/alpha.txt" } } });
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await tick();
    expect(acp.answer(asked)!.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress", rawInput: { filePath: "/outside/alpha.txt", content: "alpha" } });
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Wrote file successfully." } }], rawOutput: { output: "Wrote file successfully." } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
    acp.finish("end_turn", { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } }); await tick();
    expect(h.children[0]!.ended).toBe(1);
    expect(h.of("tool_call")[0]).toMatchObject({ call_id: "call-1", name: "write", input: { filePath: "/outside/alpha.txt", content: "alpha" } });
    expect(h.of("tool_result")[0]).toMatchObject({ call_id: "call-1", is_error: false });
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    // No store names this session here, so the usage is the ACP result's.
    expect(h.of("usage")[0]!.usage).toMatchObject({ input_tokens: 5, output_tokens: 3, total_tokens: 8 });
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end", usage: { total_tokens: 8 } });
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a denied call is rendered as a failed tool call; a server that stays after the result is stopped without failing the turn", async () => {
    const h = rig("opencode");
    const { acp } = await h.open(OPENCODE_ID, {});
    expect(acp.request("session/set_model")).toBeUndefined();
    acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "write", kind: "edit", rawInput: {} });
    const asked = acp.ask({ toolCallId: "call-1", title: "/outside", kind: "other" }); await tick();
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "deny" }); await tick();
    expect(acp.answer(asked)!.result.outcome).toEqual({ outcome: "selected", optionId: "no" });
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "failed", content: [{ type: "content", content: { type: "text", text: "The user rejected permission to use this specific tool call." } }] });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Not written." } });
    h.children[0]!.endInput = () => { h.children[0]!.ended += 1; };
    acp.finish(); await tick();
    expect(h.of("tool_result")[0]).toMatchObject({ is_error: true });
    expect([h.children[0]!.ended, h.children[0]!.stopped]).toEqual([1, 0]);
    await new Promise((done) => setTimeout(done, 3_200)); await tick();
    expect(h.children[0]!.stopped).toBe(1);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    expect(await h.end()).toBe(0);
  }, 15_000);
});
